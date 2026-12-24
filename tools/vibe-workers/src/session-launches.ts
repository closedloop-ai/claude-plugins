import { execFileSync } from "node:child_process";
import path from "node:path";
import ts from "typescript";
import { capturedJson } from "../../../plugins/vibe/lib/vibe/scripts/captured-json.mjs";

/**
 * Finds the places where source code starts a Claude or Codex session by itself. It reads the syntax tree and follows
 * values: a command held in a variable, a default, an environment fallback or a helper's parameter still counts, and a
 * helper that receives the command or its arguments is judged at each of its callers. When the arguments cannot be
 * read, the launch counts as a session.
 *
 * Out of reach: a command name that only exists at run time (read from a file or the command line), a program started
 * by another program's own configuration, a name kept in an array or map that is filled step by step, and a script piped
 * into a shell.
 */
export type Agent = "claude" | "codex";
export type Launch = {
  /** `<file>#<enclosing function>`. */
  site: string;
  line: number;
  agent: Agent;
  how: "command" | "app-server" | "sdk" | "python" | "shell";
  /** The launch, or a call that leads to it, is inside a loop or a timer. */
  loops: boolean;
  /** Its arguments come from the shared isolated launch, or are its isolation arguments. */
  isolated: boolean;
  /** Its arguments name the shared small model. */
  smallModel: boolean;
};

/** The modules that own the shared isolated launch and the small model's name. */
const SHARED_LAUNCH = /\/(?:isolated-launch|cloud-helper-launch)\.mjs$/;
const ISOLATED = /\b(?:ISOLATED_ARGS|helperLaunches|readLaunches)\b/;
const SMALL_MODEL = /\b(?:READ_MODEL|helperLaunches|readLaunches)\b/;
const EXEC = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]);
const SHELL_TEXT = new Set(["exec", "execSync"]);
const SDK = new Map<string, Agent>([["@anthropic-ai/claude-agent-sdk", "claude"], ["@anthropic-ai/claude-code", "claude"], ["@openai/codex-sdk", "codex"]]);
const TURN_METHODS = new Set(["turn/start", "review/start"]);
/** First words after which neither program runs a model. `claude plugin eval` does. */
const NO_SESSION: Record<Agent, Set<string>> = {
  claude: new Set(["auth", "--version", "-v", "--help", "-h", "mcp", "plugin", "doctor", "update", "install", "setup-token"]),
  codex: new Set(["--version", "-V", "--help", "-h", "login", "logout", "plugin", "app-server", "mcp", "features", "completion"]),
};
const MAX_DEPTH = 5;

type Fn = ts.FunctionLikeDeclaration;
/** Which call each entered function was reached through, so its parameters read that call's arguments. */
type Frames = ReadonlyMap<Fn, ts.CallExpression>;
type Value = { texts: Set<string>; params: Set<Fn>; unknown: boolean; shared: Set<string> };
type Argv = { words: Value[]; params: Set<Fn>; unknown: boolean; shared: Set<string> };

const emptyValue = (): Value => ({ texts: new Set(), params: new Set(), unknown: false, shared: new Set() });
const unknownValue = (): Value => ({ ...emptyValue(), unknown: true });
const textValue = (text: string): Value => ({ ...emptyValue(), texts: new Set([text]) });

function merge(values: Value[]): Value {
  const merged = emptyValue();
  for (const value of values) {
    for (const text of value.texts) merged.texts.add(text);
    for (const fn of value.params) merged.params.add(fn);
    for (const name of value.shared) merged.shared.add(name);
    merged.unknown ||= value.unknown;
  }
  return merged;
}

/** Either value can be the real one, so only what both share counts as shared. */
function either(values: Value[]): Value {
  const merged = merge(values);
  merged.shared = new Set([...merged.shared].filter((name) => values.every((value) => value.shared.has(name))));
  return merged;
}

function agentOf(command: string): Agent | null {
  if (/(?:^|\/)@anthropic-ai\/claude-code(?:@[\w.-]+)?$/.test(command)) return "claude";
  if (/(?:^|\/)@openai\/codex(?:@[\w.-]+)?$/.test(command)) return "codex";
  const name = path.posix.basename(command.trim()).replace(/\.(?:exe|cmd)$/, "");
  return name === "claude" || name === "codex" ? name : null;
}

/** Whether these words after the program's name start a session: true, false, or null when they cannot be read. */
export function startsSession(agent: Agent, words: Array<Set<string> | null>): boolean | null {
  if (words.some((word) => word?.size === 1 && (word.has("--help") || word.has("--version")))) return false;
  let index = 0;
  // A Codex configuration override can come before its subcommand.
  while (agent === "codex" && (words[index]?.has("-c") || words[index]?.has("--config"))) index += 2;
  const first = words[index];
  if (index >= words.length) return true;
  if (!first) return null;
  return [...first].some((word) => !NO_SESSION[agent].has(word) || (agent === "claude" && word === "plugin" && words[index + 1]?.has("eval") === true));
}

const WRAPPER = /^(?:sudo|env|nohup|exec|command|time|g?timeout|npx|bunx|pnpx|node|caffeinate|nice|setsid|xargs)$/;
const SHELL = /^(?:ba|z|da)?sh$/;
/** Programs that take a whole command as one argument, or as their last ones. */
const CARRIER = /^(?:ssh|tmux)$/;
/** `node` runs only its first word that is no flag; the words after its script are that script's own. */
const isFlag = (word: string) => word.startsWith("-");
const nameOf = (word: string | undefined) => path.posix.basename(word ?? "");
const readable = (words: string[]) => words.map((word) => (word.startsWith("$") ? null : new Set([word])));

/** The sessions one command starts, given as its words: directly, or through a shell, a wrapper or another host. */
function commandLaunches(words: string[], resolve: (word: string) => Agent | null = agentOf): Agent[] {
  const program = nameOf(words[0]);
  if (SHELL.test(program)) {
    const flag = words.findIndex((word, at) => at > 0 && /^-\w*c$/.test(word));
    return flag > 0 ? shellLaunches(words[flag + 1] ?? "").map(({ agent }) => agent) : [];
  }
  if (program === "eval") return shellLaunches(words.slice(1).join(" ")).map(({ agent }) => agent);
  if (program === "command" && /^-[vV]$/.test(words[1] ?? "")) return [];
  if (CARRIER.test(program)) {
    const carried = words.slice(1).flatMap((word) => (/\s/.test(word) ? shellLaunches(word).map(({ agent }) => agent) : []));
    if (carried.length > 0) return carried;
  }
  const start = WRAPPER.test(program) || CARRIER.test(program) ? words.findIndex((word, at) => at > 0 && resolve(word) !== null) : 0;
  const agent = start < 0 || (program === "node" && !words.slice(1, start).every(isFlag)) ? null : resolve(words[start] ?? "");
  return agent && startsSession(agent, readable(words.slice(start + 1))) !== false ? [agent] : [];
}

/** The sessions one shell text starts. Variables set to a program's name in the same text count as that program. */
export function shellLaunches(text: string): Array<{ agent: Agent; line: number }> {
  const variables = new Map<string, Agent>();
  const resolve = (word: string): Agent | null => {
    const variable = /^\$\{?(\w+)(?::?[-=]([^}]*))?\}?$/.exec(word);
    return variable ? (variables.get(variable[1] ?? "") ?? agentOf(variable[2] ?? "")) : agentOf(word);
  };
  const found: Array<{ agent: Agent; line: number }> = [];
  for (const { words, line } of shellCommands(text)) {
    let index = 0;
    for (; index < words.length; index += 1) {
      const word = words[index] ?? "";
      const assigned = /^(\w+)=(.*)$/.exec(word);
      if (assigned) {
        const agent = resolve(assigned[2] ?? "");
        if (agent) variables.set(assigned[1] ?? "", agent);
      } else if (!/^(?:if|then|else|elif|do|while|until|!|\{|local|export|readonly|declare)$/.test(word)) break;
    }
    for (const word of words) {
      const [, name = "", fallback = ""] = /^\$\{(\w+):?=([^}]*)\}$/.exec(word) ?? [];
      const agent = agentOf(fallback);
      if (agent) variables.set(name, agent);
    }
    found.push(...commandLaunches(words.slice(index), resolve).map((agent) => ({ agent, line })));
  }
  return found;
}

/** Split shell text into simple commands, reading quotes, comments, here-documents and `$(...)`. */
function shellCommands(text: string): Array<{ words: string[]; line: number }> {
  const commands: Array<{ words: string[]; line: number }> = [];
  let words: string[] = [];
  let word: string | null = null;
  let line = 1;
  let started = 1;
  let cases = 0;
  let pattern = false;
  const heredocs: Array<{ marker: string; script: boolean }> = [];
  const endWord = () => { if (word !== null) words.push(word); word = null; };
  const endCommand = () => {
    endWord();
    if (words[0] === "esac") cases -= 1;
    // A case arm's pattern names a value, never a program to run.
    if (words.length > 0 && !pattern) commands.push({ words, line: started });
    if (words[0] === "case" && words.at(-1) === "in") { cases += 1; pattern = true; }
    words = [];
  };
  /** The index after a `$(...)` that opens at `start`, with its own commands read. */
  const substitution = (start: number): number => {
    let depth = 0;
    for (let at = start; at < text.length; at += 1) {
      if (text[at] === "\\") at += 1;
      else if (text[at] === "(") depth += 1;
      else if (text[at] === ")" && (depth -= 1) === 0) {
        commands.push(...shellCommands(text.slice(start + 1, at)).map((inner) => ({ words: inner.words, line: line + inner.line - 1 })));
        return at + 1;
      }
    }
    return text.length;
  };
  for (let at = 0; at < text.length;) {
    const char = text[at] ?? "";
    if (words.length === 0 && word === null) started = line;
    if (pattern && words.length === 0 && word === null && /^esac\b/.test(text.slice(at, at + 5))) pattern = false;
    if (char === "\\") {
      if (text[at + 1] === "\n") line += 1;
      else word = (word ?? "") + (text[at + 1] ?? "");
      at += 2;
    } else if (char === "'") {
      const end = text.indexOf("'", at + 1);
      const body = text.slice(at + 1, end < 0 ? text.length : end);
      word = (word ?? "") + body;
      line += body.split("\n").length - 1;
      at = end < 0 ? text.length : end + 1;
    } else if (char === '"') {
      word ??= "";
      for (at += 1; at < text.length && text[at] !== '"';) {
        if (text[at] === "\\") { word += text[at + 1] ?? ""; at += 2; }
        else if (text[at] === "$" && text[at + 1] === "(" && text[at + 2] !== "(") at = substitution(at + 1);
        else { if (text[at] === "\n") line += 1; word += text[at] ?? ""; at += 1; }
      }
      at += 1;
    } else if (char === "$" && text[at + 1] === "(" && text[at + 2] !== "(") {
      word ??= "";
      at = substitution(at + 1);
    } else if (char === "$" && text[at + 1] === "{") {
      const end = text.indexOf("}", at);
      word = (word ?? "") + text.slice(at, end < 0 ? text.length : end + 1);
      at = end < 0 ? text.length : end + 1;
    } else if (char === "#" && word === null) {
      const end = text.indexOf("\n", at);
      at = end < 0 ? text.length : end;
    } else if (char === "<" && text[at + 1] === "<" && text[at + 2] !== "<") {
      const marker = /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(text.slice(at, at + 80));
      if (marker) heredocs.push({ marker: marker[2] ?? "", script: words.some((name) => SHELL.test(nameOf(name)) || nameOf(name) === "ssh") });
      at += marker ? marker[0].length : 2;
    } else if (char === "\n") {
      endCommand();
      line += 1;
      at += 1;
      for (const { marker, script } of heredocs.splice(0)) {
        const [body, first] = [at, line];
        let end = text.length;
        while (at < text.length) {
          const next = text.indexOf("\n", at);
          const row = text.slice(at, next < 0 ? text.length : next);
          if (row.trim() === marker) end = at;
          at = next < 0 ? text.length : next + 1;
          line += 1;
          if (end < text.length) break;
        }
        // A shell that reads the document runs it.
        if (script) commands.push(...shellCommands(text.slice(body, end)).map((inner) => ({ words: inner.words, line: first + inner.line - 1 })));
      }
    } else if (/[;&|()`]/.test(char)) {
      endCommand();
      if (pattern && char === ")") pattern = false;
      if (cases > 0 && char === ";" && text[at + 1] === ";") { pattern = true; at += 1; }
      at += 1;
    }
    else if (/\s/.test(char)) { endWord(); at += 1; }
    else { word = (word ?? "") + char; at += 1; }
  }
  endCommand();
  return commands;
}

/** Every session launch in these JavaScript and TypeScript files, given by repository path. */
export function findSessionLaunches(files: ReadonlyMap<string, string>): Launch[] {
  const absolute = (file: string) => `/${file}`;
  const read = (name: string) => files.get(name.slice(1));
  const directories = new Set<string>(["/"]);
  for (const file of files.keys()) for (let dir = path.posix.dirname(absolute(file)); !directories.has(dir); dir = path.posix.dirname(dir)) directories.add(dir);
  const options: ts.CompilerOptions = { allowJs: true, noLib: true, types: [], module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ESNext };
  const host: ts.CompilerHost = {
    fileExists: (name) => read(name) !== undefined,
    readFile: read,
    directoryExists: (name) => directories.has(name.replace(/(.)\/$/, "$1")),
    getSourceFile: (name, target) => {
      const text = read(name);
      return text === undefined ? undefined : ts.createSourceFile(name, text, target, true);
    },
    getDefaultLibFileName: () => "/lib.d.ts",
    writeFile: () => undefined,
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };
  const program = ts.createProgram({ rootNames: [...files.keys()].map(absolute), options, host });
  const checker = program.getTypeChecker();

  const declarationOf = (node: ts.Node): ts.Declaration | undefined => {
    const parent = node.parent;
    let symbol = ts.isShorthandPropertyAssignment(parent) ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
      const target = checker.getAliasedSymbol(symbol);
      if (target.declarations?.length) symbol = target;
    }
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  };
  const symbolOf = (node: ts.Node) => checker.getSymbolAtLocation(node);
  /** Every value given to a variable or property after its declaration. */
  const assigned = new Map<ts.Symbol, ts.Expression[]>();
  const noteAssignments = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken].includes(node.operatorToken.kind)) {
      const symbol = ts.isIdentifier(node.left) ? symbolOf(node.left) : ts.isPropertyAccessExpression(node.left) ? symbolOf(node.left.name) : undefined;
      if (symbol) assigned.set(symbol, [...(assigned.get(symbol) ?? []), node.right]);
    }
    ts.forEachChild(node, noteAssignments);
  };
  for (const source of program.getSourceFiles()) noteAssignments(source);
  const reading = new Set<ts.Symbol>();
  /** Reads the later values of a name, once: a value that depends on itself adds nothing new. */
  const later = <T>(node: ts.Node, read: (value: ts.Expression) => T): T[] => {
    const symbol = symbolOf(node);
    const values = symbol ? assigned.get(symbol) : undefined;
    if (!symbol || !values || reading.has(symbol)) return [];
    reading.add(symbol);
    try { return values.map(read); } finally { reading.delete(symbol); }
  };
  const moduleText = (node: ts.Node | undefined) => (node && ts.isStringLiteralLike(node) ? node.text.replace(/^node:/, "") : "");
  const unwrap = (node: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
    return node;
  };
  /** `require("child_process")`, `import("node:child_process")` or a namespace import of it. */
  const isChildProcess = (raw: ts.Expression): boolean => {
    const node = unwrap(raw);
    if (ts.isCallExpression(node)) {
      return (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")) && moduleText(node.arguments[0]) === "child_process";
    }
    if (!ts.isIdentifier(node)) return false;
    const declaration = declarationOf(node);
    if (!declaration) return false;
    if (ts.isNamespaceImport(declaration)) return moduleText(declaration.parent.parent.moduleSpecifier) === "child_process";
    if (ts.isImportClause(declaration)) return moduleText(declaration.parent.moduleSpecifier) === "child_process";
    return ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined && isChildProcess(declaration.initializer);
  };

  /** The parameter a binding belongs to: its function, position and, for a destructured one, the property it reads. */
  const parameterOf = (declaration: ts.Declaration): { fn: Fn; index: number; property: string | null; fallback: ts.Expression | undefined } | null => {
    if (ts.isParameter(declaration)) {
      const fn = declaration.parent as Fn;
      return { fn, index: fn.parameters.indexOf(declaration), property: null, fallback: declaration.initializer };
    }
    if (!ts.isBindingElement(declaration) || !ts.isObjectBindingPattern(declaration.parent) || !ts.isParameter(declaration.parent.parent)) return null;
    const parameter = declaration.parent.parent;
    const fn = parameter.parent as Fn;
    return { fn, index: fn.parameters.indexOf(parameter), property: (declaration.propertyName ?? declaration.name).getText(), fallback: declaration.initializer };
  };
  const propertyOf = (object: ts.Expression, name: string): ts.Expression | null | undefined => {
    if (!ts.isObjectLiteralExpression(object)) return undefined;
    let spread = false;
    for (const property of [...object.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) spread = true;
      else if (property.name?.getText().replace(/^["']|["']$/g, "") === name) {
        if (ts.isPropertyAssignment(property)) return property.initializer;
        if (ts.isShorthandPropertyAssignment(property)) return property.name;
      }
    }
    return spread ? undefined : null;
  };
  /** The expressions a parameter can hold here: its caller's argument when known, and its default. */
  const parameterSources = (declaration: ts.Declaration, frames: Frames): { fn: Fn; known: boolean; sources: Array<[ts.Expression, Frames]> } | null => {
    const parameter = parameterOf(declaration);
    if (!parameter) return null;
    const { fn, index, property, fallback } = parameter;
    const sources: Array<[ts.Expression, Frames]> = [];
    const call = frames.get(fn);
    if (!call) return { fn, known: false, sources: fallback ? [[fallback, frames]] : [] };
    const outer = new Map(frames);
    outer.delete(fn);
    const argument = call.arguments[index];
    const given = argument && property !== null ? propertyOf(unwrap(argument), property) : argument;
    if (given) return { fn, known: true, sources: [[given, outer]] };
    if (fallback) sources.push([fallback, frames]);
    return { fn, known: given === null || argument === undefined, sources };
  };
  /** What `options.name` holds when `options` is a parameter: the property its caller gave, once the caller is known. */
  const optionSource = (node: ts.Expression, frames: Frames): { fn: Fn; source: [ts.Expression, Frames] | null } | null => {
    if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return null;
    const declaration = declarationOf(node.expression);
    if (!declaration || !ts.isParameter(declaration)) return null;
    const parameter = parameterSources(declaration, frames);
    if (!parameter) return null;
    for (const [object, outer] of parameter.sources) {
      const given = propertyOf(unwrap(object), node.name.text);
      if (given) return { fn: parameter.fn, source: [given, outer] };
    }
    return { fn: parameter.fn, source: null };
  };
  const returned = (fn: Fn): ts.Expression[] => {
    if (!fn.body) return [];
    if (!ts.isBlock(fn.body)) return [fn.body];
    const results: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isReturnStatement(node) && node.expression) results.push(node.expression);
      else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
    };
    ts.forEachChild(fn.body, visit);
    return results;
  };
  const functionOf = (declaration: ts.Declaration | undefined): Fn | null => {
    if (!declaration) return null;
    if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) return declaration;
    const initializer = (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) && declaration.initializer ? unwrap(declaration.initializer) : null;
    return initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) ? initializer : null;
  };
  /** What a called expression can be: `child_process` functions by name, and functions in these files. */
  const targets = (raw: ts.Expression, frames: Frames, depth = 0): { exec: Set<string>; fns: Set<Fn> } => {
    const found = { exec: new Set<string>(), fns: new Set<Fn>() };
    const add = (more: { exec: Set<string>; fns: Set<Fn> }) => {
      for (const name of more.exec) found.exec.add(name);
      for (const fn of more.fns) found.fns.add(fn);
    };
    if (depth > MAX_DEPTH) return found;
    const node = unwrap(raw);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) found.fns.add(node);
    else if (ts.isConditionalExpression(node)) { add(targets(node.whenTrue, frames, depth + 1)); add(targets(node.whenFalse, frames, depth + 1)); }
    else if (ts.isBinaryExpression(node)) { add(targets(node.left, frames, depth + 1)); add(targets(node.right, frames, depth + 1)); }
    else if (ts.isCallExpression(node)) {
      // promisify(execFile) and spawn.bind(null) still run the function they wrap.
      const inner = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "bind" ? node.expression.expression : node.arguments[0];
      if (inner && (/promisify$/.test(node.expression.getText()) || inner !== node.arguments[0])) add(targets(inner, frames, depth + 1));
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = ts.isPropertyAccessExpression(node) ? node.name.text : moduleText(node.argumentExpression);
      if (EXEC.has(name) && isChildProcess(node.expression)) found.exec.add(name);
      else {
        const fn = functionOf(declarationOf(ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression));
        if (fn) found.fns.add(fn);
      }
    } else if (ts.isIdentifier(node)) {
      const declaration = declarationOf(node);
      if (!declaration) return found;
      const fn = functionOf(declaration);
      if (fn) found.fns.add(fn);
      else if (ts.isImportSpecifier(declaration)) {
        const name = (declaration.propertyName ?? declaration.name).text;
        if (EXEC.has(name) && moduleText(declaration.parent.parent.parent.moduleSpecifier) === "child_process") found.exec.add(name);
      } else {
        const parameter = parameterSources(declaration, frames);
        if (parameter) for (const [source, outer] of parameter.sources) add(targets(source, outer, depth + 1));
        else if (ts.isBindingElement(declaration) && ts.isVariableDeclaration(declaration.parent.parent)) {
          const name = (declaration.propertyName ?? declaration.name).getText();
          const source = declaration.parent.parent.initializer;
          if (EXEC.has(name) && source && isChildProcess(source)) found.exec.add(name);
        } else if (ts.isVariableDeclaration(declaration) && declaration.initializer) add(targets(declaration.initializer, frames, depth + 1));
      }
    }
    return found;
  };

  /** The place of a name in a destructured list, such as `const [command, ...args] = words`. */
  const listPlace = (declaration: ts.Declaration): { list: ts.Expression; index: number; rest: boolean } | null => {
    if (!ts.isBindingElement(declaration) || !ts.isArrayBindingPattern(declaration.parent) || !ts.isVariableDeclaration(declaration.parent.parent)) return null;
    const list = declaration.parent.parent.initializer;
    return list ? { list, index: declaration.parent.elements.indexOf(declaration), rest: declaration.dotDotDotToken !== undefined } : null;
  };
  /** One word of a list. When the list cannot be read, the word still depends on what the list depends on. */
  const wordAt = (list: ts.Expression, index: number, frames: Frames, depth: number): Value => {
    const { words, params, shared, unknown } = evaluateArgv(list, frames, depth + 1);
    const word = words[index];
    return word && !(unknown && word.texts.size === 0) ? word : { texts: new Set(), params, shared, unknown: true };
  };
  const wordsFrom = (list: ts.Expression, start: number, frames: Frames, depth: number): Argv => {
    const argv = evaluateArgv(list, frames, depth + 1);
    return { ...argv, words: argv.words.length > start ? argv.words.slice(start) : argv.unknown ? [unknownValue()] : [] };
  };
  const objectBehind = (raw: ts.Expression): ts.ObjectLiteralExpression | null => {
    let node = unwrap(raw);
    if (ts.isIdentifier(node)) {
      const declaration = declarationOf(node);
      if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return null;
      node = unwrap(declaration.initializer);
    }
    if (ts.isCallExpression(node) && /\.freeze$/.test(node.expression.getText()) && node.arguments[0]) node = unwrap(node.arguments[0]);
    return ts.isObjectLiteralExpression(node) ? node : null;
  };
  const isShared = (declaration: ts.Declaration | undefined) => declaration !== undefined && SHARED_LAUNCH.test(declaration.getSourceFile().fileName);
  /** The texts an expression can hold, and which entered functions' parameters it still depends on. */
  const evaluate = (raw: ts.Expression, frames: Frames, depth = 0): Value => {
    if (depth > MAX_DEPTH * 2) return unknownValue();
    const next = (node: ts.Expression, at = frames) => evaluate(node, at, depth + 1);
    const node = unwrap(raw);
    if (ts.isStringLiteralLike(node)) return textValue(node.text);
    if (ts.isTemplateExpression(node)) {
      let texts = [node.head.text];
      const parts: Value[] = [];
      for (const span of node.templateSpans) {
        const part = next(span.expression);
        parts.push(part);
        const inserted = part.texts.size > 0 ? [...part.texts] : ["\0"];
        texts = texts.flatMap((text) => inserted.map((value) => text + value + span.literal.text)).slice(0, 32);
      }
      return { ...merge(parts), texts: new Set(texts) };
    }
    if (ts.isBinaryExpression(node)) {
      const [left, right] = [next(node.left), next(node.right)];
      if (node.operatorToken.kind !== ts.SyntaxKind.PlusToken) return merge([left, right]);
      const joined = merge([left, right]);
      joined.texts = new Set([...(left.texts.size ? left.texts : ["\0"])].flatMap((a) => [...(right.texts.size ? right.texts : ["\0"])].map((b) => a + b)));
      return joined;
    }
    if (ts.isConditionalExpression(node)) return either([next(node.whenTrue), next(node.whenFalse)]);
    if (ts.isIdentifier(node)) {
      const others = later(node, (value) => next(value));
      if (others.length > 0) {
        const declaration = declarationOf(node);
        const first = declaration && ts.isVariableDeclaration(declaration) && !declaration.initializer && !ts.isForOfStatement(declaration.parent.parent) ? [] : [initial(node, frames, depth)];
        return either([...first, ...others]);
      }
    }
    return initial(node, frames, depth);
  };
  /** The value a name or expression has before any later assignment. */
  const initial = (node: ts.Expression, frames: Frames, depth: number): Value => {
    const next = (inner: ts.Expression, at = frames) => evaluate(inner, at, depth + 1);
    if (ts.isIdentifier(node)) {
      const declaration = declarationOf(node);
      if (!declaration) return unknownValue();
      if (isShared(declaration)) return { ...unknownValue(), shared: new Set([node.text]) };
      const parameter = parameterSources(declaration, frames);
      if (parameter) {
        const value = merge(parameter.sources.map(([source, outer]) => next(source, outer)));
        if (!parameter.known) frames.has(parameter.fn) ? (value.unknown = true) : value.params.add(parameter.fn);
        return value;
      }
      if (ts.isVariableDeclaration(declaration)) {
        const list = declaration.parent.parent;
        if (ts.isForOfStatement(list)) {
          const items = unwrap(list.expression);
          return ts.isArrayLiteralExpression(items) ? merge(items.elements.map((item) => next(item))) : next(items);
        }
        if (declaration.initializer) return next(declaration.initializer);
      }
      const place = listPlace(declaration);
      if (place && !place.rest) return wordAt(place.list, place.index, frames, depth);
      if (ts.isBindingElement(declaration) && ts.isVariableDeclaration(declaration.parent.parent) && declaration.parent.parent.initializer) {
        const source = unwrap(declaration.parent.parent.initializer);
        const given = ts.isObjectBindingPattern(declaration.parent) ? propertyOf(source, (declaration.propertyName ?? declaration.name).getText()) : undefined;
        return merge([given ? next(given) : { ...next(source), texts: new Set<string>(), unknown: true }, ...(declaration.initializer ? [next(declaration.initializer)] : [])]);
      }
      return unknownValue();
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const member = ts.isPropertyAccessExpression(node) ? declarationOf(node.name) : undefined;
      if (member && isShared(member)) return { ...unknownValue(), shared: new Set([node.getText()]) };
      const values = ts.isPropertyAccessExpression(node) ? later(node.name, (value) => next(value)) : [];
      if (member && (ts.isPropertyAssignment(member) || ts.isPropertyDeclaration(member)) && member.initializer) values.push(next(member.initializer));
      if (values.length > 0) return either(values);
      if (ts.isElementAccessExpression(node)) {
        const key = unwrap(node.argumentExpression);
        if (ts.isNumericLiteral(key)) return wordAt(node.expression, Number(key.text), frames, depth);
        const table = objectBehind(node.expression);
        const given = table && ts.isStringLiteralLike(key) ? propertyOf(table, key.text) : null;
        if (given) return next(given);
        const rows = table?.properties.flatMap((property) => (ts.isPropertyAssignment(property) ? [next(property.initializer)] : [])) ?? [];
        if (rows.length > 0) return either(rows);
      }
      const option = optionSource(node, frames);
      if (option?.source) return next(...option.source);
      if (option && !frames.has(option.fn)) return { ...unknownValue(), params: new Set([option.fn]) };
      // The object's own text is not the property's, but where it came from still matters.
      return { ...next(node.expression), texts: new Set(), unknown: true };
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && ["join", "resolve"].includes(callee.name.text)) {
        const last = node.arguments.at(-1);
        return last ? next(last) : unknownValue();
      }
      if (ts.isPropertyAccessExpression(callee) && ["freeze", "trim", "toString"].includes(callee.name.text)) return next(node.arguments[0] ?? callee.expression);
      const { fns } = targets(callee, frames);
      const results = [...fns].flatMap((fn) => isShared(fn) ? [{ ...unknownValue(), shared: new Set([callee.getText()]) }]
        : frames.has(fn) ? [unknownValue()] : returned(fn).map((result) => next(result, new Map([...frames, [fn, node]]))));
      return results.length > 0 ? merge(results) : unknownValue();
    }
    return unknownValue();
  };
  /** The words of an argument list in order. After a part that cannot be read, later words are kept but no longer placed. */
  const evaluateArgv = (raw: ts.Expression | undefined, frames: Frames, depth = 0): Argv => {
    const argv: Argv = { words: [], params: new Set(), unknown: false, shared: new Set() };
    if (!raw) return argv;
    const opaque = (value: Value) => {
      argv.words.push({ ...value, texts: new Set(), unknown: true });
      argv.unknown = true;
      for (const fn of value.params) argv.params.add(fn);
      for (const name of value.shared) argv.shared.add(name);
    };
    const append = (more: Argv) => {
      argv.words.push(...more.words);
      argv.unknown ||= more.unknown;
      for (const fn of more.params) argv.params.add(fn);
      for (const name of more.shared) argv.shared.add(name);
    };
    /** Any of these lists can be the real one. An empty one keeps the others' words, but nothing it lacks is shared. */
    const branches = (lists: Argv[]) => {
      const shared = new Set(lists.flatMap((list) => [...list.shared].filter((name) => lists.every((other) => other.shared.has(name)))));
      const filled = lists.filter(({ words }) => words.length > 0);
      append({ words: Array.from({ length: Math.max(0, ...filled.map(({ words }) => words.length)) }, (_, index) => either(filled.flatMap(({ words }) => words[index] ?? []))),
        params: new Set(lists.flatMap(({ params }) => [...params])), unknown: lists.some(({ unknown }) => unknown), shared });
    };
    const node = unwrap(raw);
    const next = (inner: ts.Expression, at = frames) => append(evaluateArgv(inner, at, depth + 1));
    if (depth > MAX_DEPTH * 2) opaque(unknownValue());
    else if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) {
        if (ts.isSpreadElement(element)) next(element.expression);
        else {
          const value = evaluate(element, frames);
          argv.words.push(value);
          for (const fn of value.params) argv.params.add(fn);
          for (const name of value.shared) argv.shared.add(name);
        }
      }
    } else if (ts.isConditionalExpression(node)) {
      branches([evaluateArgv(node.whenTrue, frames, depth + 1), evaluateArgv(node.whenFalse, frames, depth + 1)]);
    } else if (ts.isIdentifier(node) && !reading.has(symbolOf(node) as ts.Symbol) && assigned.has(symbolOf(node) as ts.Symbol)) {
      const declaration = declarationOf(node);
      const others = later(node, (value) => evaluateArgv(value, frames, depth + 1));
      const first = declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? [evaluateArgv(declaration.initializer, frames, depth + 1)] : [];
      branches([...first, ...others]);
    } else if (ts.isIdentifier(node) && listPlace(declarationOf(node) ?? node as never)?.rest) {
      const place = listPlace(declarationOf(node) as ts.Declaration);
      if (place) append(wordsFrom(place.list, place.index, frames, depth));
    } else if (optionSource(node, frames)?.source) next(...(optionSource(node, frames)?.source as [ts.Expression, Frames]));
    else if (ts.isIdentifier(node)) {
      const declaration = declarationOf(node);
      const parameter = declaration && !isShared(declaration) ? parameterSources(declaration, frames) : null;
      if (parameter) {
        for (const [source, outer] of parameter.sources) next(source, outer);
        if (!parameter.known) {
          argv.unknown = true;
          if (!frames.has(parameter.fn)) argv.params.add(parameter.fn);
          if (parameter.sources.length === 0) argv.words.push({ ...unknownValue(), params: new Set([parameter.fn]) });
        }
      } else if (declaration && !isShared(declaration) && ts.isVariableDeclaration(declaration) && declaration.initializer && !ts.isForOfStatement(declaration.parent.parent)) next(declaration.initializer);
      else opaque(evaluate(node, frames));
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "freeze" && node.arguments[0]) next(node.arguments[0]);
      else if (ts.isPropertyAccessExpression(callee) && callee.name.text === "slice" && node.arguments[0] && ts.isNumericLiteral(node.arguments[0])) {
        append(wordsFrom(callee.expression, Number(node.arguments[0].text), frames, depth));
      } else if (ts.isPropertyAccessExpression(callee) && ["concat", "slice", "filter"].includes(callee.name.text)) next(callee.expression);
      else {
        const fns = [...targets(callee, frames).fns].filter((fn) => !isShared(fn) && !frames.has(fn));
        const results = fns.flatMap((fn) => returned(fn).map((result): [ts.Expression, Frames] => [result, new Map([...frames, [fn, node]])]));
        const [only] = results;
        if (results.length === 1 && only) next(only[0], only[1]);
        else opaque(evaluate(node, frames));
      }
    } else opaque(evaluate(node, frames));
    return argv;
  };

  const nodes: ts.Node[] = [];
  const calls: ts.CallExpression[] = [];
  const launches: Launch[] = [];
  const reported = new Set<ts.Node>();
  const enclosing = (node: ts.Node): string => {
    for (let at = node.parent; at; at = at.parent) {
      if (!ts.isFunctionLike(at)) continue;
      if (at.name) return at.name.getText();
      if (ts.isVariableDeclaration(at.parent) || ts.isPropertyAssignment(at.parent)) return at.parent.name.getText();
    }
    return "(top level)";
  };
  const looped = (node: ts.Node): boolean => {
    for (let at: ts.Node = node; at.parent; at = at.parent) {
      if (ts.isIterationStatement(at.parent, false) && !(ts.isForOfStatement(at.parent) && at.parent.expression === at)) return true;
      if (ts.isCallExpression(at.parent) && ts.isFunctionLike(at) && /(?:^|\.)(?:setInterval|forEach|map|flatMap)$/.test(at.parent.expression.getText())) return true;
      if (ts.isFunctionLike(at.parent) && at.parent.name) return false;
    }
    return false;
  };
  const report = (node: ts.Node, agent: Agent, how: Launch["how"], shared: Set<string> = new Set()) => {
    if (reported.has(node)) return;
    reported.add(node);
    const source = node.getSourceFile();
    const names = [...shared].join(" ");
    launches.push({ site: `${source.fileName.slice(1)}#${enclosing(node)}`, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      agent, how, loops: repeated(node), isolated: ISOLATED.test(names), smallModel: SMALL_MODEL.test(names) });
  };
  for (const source of program.getSourceFiles()) {
    const visit = (node: ts.Node): void => {
      nodes.push(node);
      if (ts.isCallExpression(node)) calls.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const reportNamed = (): void => {
    for (const node of nodes) {
      const specifier = ts.isImportDeclaration(node) ? node.moduleSpecifier
        : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require") ? node.arguments[0] : undefined;
      const sdk = SDK.get(moduleText(specifier));
      if (sdk) report(node, sdk, "sdk");
      if (ts.isPropertyAssignment(node) && node.name.getText() === "method" && [...evaluate(node.initializer, new Map()).texts].some((text) => TURN_METHODS.has(text))) report(node, "codex", "app-server");
    }
  };
  const callersOf = new Map<Fn, ts.CallExpression[]>();
  const direct = new Map<ts.CallExpression, ReturnType<typeof targets>>();
  const addCaller = (fn: Fn, call: ts.CallExpression) => {
    const known = callersOf.get(fn) ?? [];
    if (!known.includes(call)) callersOf.set(fn, [...known, call]);
  };
  for (const call of calls) {
    const called = targets(call.expression, new Map());
    direct.set(call, called);
    for (const fn of called.fns) addCaller(fn, call);
  }
  // A call of a parameter runs whatever function each caller passed for it.
  for (const call of calls) {
    const callee = unwrap(call.expression);
    const declaration = ts.isIdentifier(callee) ? declarationOf(callee) : undefined;
    const parameter = declaration ? parameterOf(declaration) : null;
    if (!parameter) continue;
    for (const caller of callersOf.get(parameter.fn) ?? []) {
      const passed = targets(call.expression, new Map([[parameter.fn, caller]]));
      const called = direct.get(call);
      for (const name of passed.exec) called?.exec.add(name);
      for (const fn of passed.fns) { called?.fns.add(fn); addCaller(fn, call); }
    }
  }
  // A function handed to a timer, a promise or an event runs from there, so handing over itself starts it again.
  const handedOver = new Map<Fn, ts.CallExpression[]>();
  for (const call of calls) {
    if (!/(?:^|\.)(?:setTimeout|setImmediate|queueMicrotask|nextTick|then|catch|finally|on|once|addEventListener)$/.test(call.expression.getText())) continue;
    for (const argument of call.arguments) for (const fn of targets(argument, new Map()).fns) handedOver.set(fn, [...(handedOver.get(fn) ?? []), call]);
  }
  const timed = new Set<Fn>();
  for (const call of calls) {
    if (!/(?:^|\.)(?:setInterval|forEach|map|flatMap)$/.test(call.expression.getText())) continue;
    for (const argument of call.arguments) for (const fn of targets(argument, new Map()).fns) timed.add(fn);
  }
  const functionAround = (node: ts.Node): Fn | null => {
    for (let at = node.parent; at; at = at.parent) if (ts.isFunctionLike(at)) return at as Fn;
    return null;
  };
  /** Whether this call runs more than once for one start: its own loop or timer, one around a call that leads here, or a way back to itself. */
  const repeated = (node: ts.Node, chain: Fn[] = [], done: Set<Fn> = new Set()): boolean => {
    if (looped(node)) return true;
    const fn = functionAround(node);
    if (!fn) return false;
    if (chain.includes(fn)) return true;
    if (done.has(fn)) return false;
    if (timed.has(fn)) return true;
    // A named inner function runs where it is called; an unnamed one is part of the function around it.
    const callers = [...(callersOf.get(fn) ?? []), ...(handedOver.get(fn) ?? [])];
    const again = callers.some((call) => repeated(call, [...chain, fn], done)) || (callers.length === 0 && repeated(fn, [...chain, fn], done));
    done.add(fn);
    return again;
  };

  reportNamed();

  type Verdict = "session" | "none" | "undecided";
  /** Judge one process start as seen through `frames`, and report it where its command and arguments become known. */
  const judge = (call: ts.CallExpression, exec: Set<string>, frames: Frames, site: ts.CallExpression, depth: number): void => {
    const [commandNode, argsNode] = call.arguments;
    if (!commandNode) return;
    const command = evaluate(commandNode, frames);
    const argv = [...exec].every((name) => SHELL_TEXT.has(name)) && exec.size > 0 ? evaluateArgv(undefined, frames) : evaluateArgv(argsNode, frames);
    const found: Array<{ agent: Agent; verdict: Verdict }> = [];
    const verdictOf = (agent: Agent, words: Value[]): Verdict => {
      const starts = startsSession(agent, words.map((word) => (word.texts.size > 0 ? word.texts : null)));
      return starts === null ? "undecided" : starts ? "session" : "none";
    };
    for (const text of command.texts) {
      const agent = agentOf(text);
      if (agent) found.push({ agent, verdict: verdictOf(agent, argv.words) });
      else if (SHELL.test(nameOf(text)) || CARRIER.test(nameOf(text))) {
        const options = call.arguments[2] && objectBehind(call.arguments[2]);
        const input = options ? propertyOf(options, "input") : null;
        for (const word of [...argv.words, ...(input ? [evaluate(input, frames)] : [])]) {
          for (const script of word.texts) found.push(...shellLaunches(script).map(({ agent: inner }) => ({ agent: inner, verdict: "session" as const })));
        }
      } else if (WRAPPER.test(path.posix.basename(text))) {
        const inner = argv.words.findIndex((word) => [...word.texts].some((value) => agentOf(value) !== null));
        const name = [...(argv.words[inner]?.texts ?? [])].map(agentOf).find((value) => value !== null);
        if (name && (nameOf(text) !== "node" || argv.words.slice(0, inner).every((word) => [...word.texts].some(isFlag)))) found.push({ agent: name, verdict: verdictOf(name, argv.words.slice(inner + 1)) });
      } else if (/\s/.test(text)) found.push(...shellLaunches(text.replaceAll("\0", "$unknown")).map(({ agent: inner }) => ({ agent: inner, verdict: "session" as const })));
    }
    const session = found.find(({ verdict }) => verdict === "session");
    if (session) return report(site, session.agent, "command", argv.shared);
    const undecided = found.find(({ verdict }) => verdict === "undecided");
    const waiting = new Set([...command.params, ...argv.params]);
    let lifted = false;
    if (depth < MAX_DEPTH && (undecided || found.length === 0)) {
      for (const fn of waiting) {
        for (const caller of callersOf.get(fn) ?? []) {
          lifted = true;
          judge(call, exec, new Map([...frames, [fn, caller]]), caller, depth + 1);
        }
      }
    }
    if (undecided && !lifted) report(site, undecided.agent, "command", argv.shared);
  };
  for (const call of calls) {
    const called = direct.get(call);
    if (!called) continue;
    if (called.exec.size > 0) judge(call, called.exec, new Map(), call, 0);
    else if (called.fns.size === 0 && call.arguments.length > 1 && call.arguments[0] && !/^console\./.test(call.expression.getText())) {
      // An injected runner: nothing says what it does, so a program name followed by its arguments counts.
      const second = unwrap(call.arguments[1] as ts.Expression);
      const listed = ts.isArrayLiteralExpression(second) || ts.isIdentifier(second);
      if (listed && [...evaluate(call.arguments[0], new Map()).texts].some((text) => agentOf(text) !== null) && evaluateArgv(second, new Map()).words.length > 0) judge(call, new Set(), new Map(), call, 0);
    }
    const first = call.arguments[0];
    if (first && !(ts.isPropertyAccessExpression(call.expression) && /^(?:includes|has|add|startsWith|test|equal)$/.test(call.expression.name.text)) &&
      [...evaluate(first, new Map()).texts].some((text) => TURN_METHODS.has(text))) report(call, "codex", "app-server");
  }
  return launches.sort((a, b) => a.site.localeCompare(b.site) || a.line - b.line);
}

const PYTHON_COMMANDS = `
import ast, json, sys
STARTS = {"run", "Popen", "call", "check_call", "check_output", "system", "popen", "create_subprocess_exec", "create_subprocess_shell"}
out = []
def is_agent(text):
    return text is not None and text.replace("\\\\", "/").split("/")[-1] in ("claude", "codex")
def choose(values):
    known = [value for value in values if value is not None]
    return next((value for value in known if is_agent(value)), known[0] if known else None)
def text_of(item, assigned):
    """The text a value holds, or "$name" for one that is only known by its name."""
    if isinstance(item, ast.Constant):
        return item.value if isinstance(item.value, str) else None
    if isinstance(item, ast.Starred):
        return text_of(item.value, assigned)
    if isinstance(item, ast.JoinedStr):
        return "".join(part.value if isinstance(part, ast.Constant) else text_of(part.value, assigned) or "$unknown" for part in item.values)
    if isinstance(item, ast.BinOp) and isinstance(item.op, ast.Add):
        return (text_of(item.left, assigned) or "$unknown") + (text_of(item.right, assigned) or "$unknown")
    if isinstance(item, ast.BoolOp):
        return choose([text_of(value, assigned) for value in item.values])
    if isinstance(item, ast.IfExp):
        return choose([text_of(item.body, assigned), text_of(item.orelse, assigned)])
    if isinstance(item, ast.Subscript):
        key = text_of(item.slice, assigned)
        return "$" + key if key else None
    if isinstance(item, ast.Call):
        called = getattr(item.func, "attr", None) or getattr(item.func, "id", None)
        if called in ("get", "getenv") and item.args:
            key = text_of(item.args[0], assigned)
            return choose([text_of(value, assigned) for value in item.args[1:]] + ["$" + key if key else None])
        return text_of(item.args[0], assigned) if called in ("which", "str", "Path", "expanduser") and item.args else None
    label = getattr(item, "id", None) or getattr(item, "arg", None) or getattr(item, "attr", None)
    return assigned.get(label) or (None if label is None else "$" + label)
def visit(node, function, assigned, name):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        function = node.name
    if isinstance(node, (ast.List, ast.Tuple)) and node.elts:
        out.append({"file": name, "line": node.lineno, "function": function, "words": [text_of(item, assigned) for item in node.elts]})
    if isinstance(node, ast.Call) and node.args:
        called = str(getattr(node.func, "attr", None) or getattr(node.func, "id", None))
        if called in STARTS or called.startswith(("exec", "spawn")):
            row = [text_of(item, assigned) for item in node.args]
            out.append({"file": name, "line": node.lineno, "function": function, "words": row, "text": row[0] if len(row) == 1 or called == "run" else None})
    for child in ast.iter_child_nodes(node):
        visit(child, function, assigned, name)
for name, text in json.load(sys.stdin).items():
    tree = ast.parse(text)
    assigned = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    value = text_of(node.value, assigned)
                    if value is not None and not value.startswith("$"):
                        assigned[target.id] = choose([assigned.get(target.id), value])
    visit(tree, "(top level)", assigned, name)
print(json.dumps(out))
`;

/**
 * The Python argument lists and command strings that start a session, read by Python's own parser. A name such as
 * `codex_binary` counts as that program, and a list counts wherever it is built, since another function may run it.
 */
export function findPythonLaunches(files: ReadonlyMap<string, string>): Launch[] {
  if (files.size === 0) return [];
  type Row = { file: string; line: number; function: string; words: Array<string | null>; text?: string | null };
  const rows = capturedJson(execFileSync("python3", ["-c", PYTHON_COMMANDS], { input: JSON.stringify(Object.fromEntries(files)), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })) as Row[];
  return rows.flatMap((row) => {
    const named = (word: string | null) => /^\$(claude|codex)(?:_(?:bin|binary|path|cli|cmd))$/i.exec(word ?? "")?.[1]?.toLowerCase() ?? word ?? "$unknown";
    const direct = commandLaunches(row.words.map(named));
    const agents = direct.length > 0 ? direct : shellLaunches(row.text && /\s/.test(row.text) ? row.text : "").map(({ agent }) => agent);
    return agents.map((agent): Launch => ({ site: `${row.file}#${row.function}`, line: row.line, agent, how: "python", loops: false, isolated: false, smallModel: false }));
  });
}

/** The shell scripts' launches. */
export function findShellLaunches(files: ReadonlyMap<string, string>): Launch[] {
  return [...files].flatMap(([file, text]) => shellLaunches(text).map(({ agent, line }): Launch => ({ site: `${file}#(file)`, line, agent, how: "shell", loops: false, isolated: false, smallModel: false })));
}

/** What a listed launch is for. */
export type Use = {
  why: string;
  /** Vibe starts it again by itself, without a new request. */
  repeats: boolean;
  /** It only fetches an answer that a program could read; the model decides nothing. */
  mechanical: boolean;
  /** `small` is the shared small model. */
  model: string;
  /** `approval`: loaded on purpose, because the person's approval mode decides whether the call may run. */
  settings: "none" | "loaded" | "approval";
  /** For a launch found inside a loop that does not repeat: what each pass needs. */
  onceFor?: string;
};
export type Listed = { site: string; agent: Agent; launches?: number; uses: Use[] };

/** What is wrong between the launches in the source and the list, one line each. */
export function launchProblems(found: Launch[], list: Listed[]): string[] {
  const problems: string[] = [];
  for (const launch of found) {
    if (!list.some(({ site, agent }) => site === launch.site && agent === launch.agent)) {
      problems.push(`${launch.site} (line ${launch.line}) starts a ${launch.agent} session and is not on the list. Say why it starts, whether it repeats, its model and whether it loads the person's settings.`);
    }
  }
  for (const { site, agent, launches = 1, uses } of list) {
    const here = found.filter((launch) => launch.site === site && launch.agent === agent);
    if (here.length !== launches) problems.push(`${site} is listed with ${launches} ${agent} launch(es) and has ${here.length}.`);
    const isolated = here.every((launch) => launch.isolated);
    const smallModel = here.every((launch) => launch.smallModel);
    for (const use of uses) {
      const cheap = use.repeats || (use.mechanical && use.settings !== "approval");
      if (cheap && (use.settings !== "none" || use.model !== "small")) problems.push(`${site} ${use.repeats ? "repeats" : "only fetches a mechanical answer"}, so it must use the shared isolated launch and the small model.`);
      if (use.settings === "none" && !isolated) problems.push(`${site} is listed without the person's settings, but does not use the shared isolated launch.`);
      if (use.model === "small" && !smallModel) problems.push(`${site} is listed on the small model, but does not name it.`);
    }
    if (here.some((launch) => launch.loops) && !uses.some((use) => use.repeats || use.onceFor)) problems.push(`${site} starts inside a loop, so its entry must say that it repeats, or what each pass needs.`);
  }
  return problems;
}
