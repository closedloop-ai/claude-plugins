export { assertedRenderedValues } from "./asserted-rendered-value.js";

export { registeredStoryNames, storyCollectionGlobs } from "./story-registration.js";
export { storyFlagBindings, exportedStoryRenderer } from "./story-render.js";
export { storyFlagArms } from "./story-flag-arms.js";
import { posix } from "node:path";
import * as ts from "typescript";
import { storyRenderSource } from "./story-play-diff.js";

export const BUNDLED_TYPESCRIPT_VERSION = ts.version;

const SCRIPT_KINDS: Readonly<Record<string, ts.ScriptKind>> = {
  ".ts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".js": ts.ScriptKind.JS,
  ".jsx": ts.ScriptKind.JSX,
  ".mts": ts.ScriptKind.TS,
  ".cts": ts.ScriptKind.TS,
  ".mjs": ts.ScriptKind.JS,
  ".cjs": ts.ScriptKind.JS,
};

function scriptKind(file: string): ts.ScriptKind | null {
  const extension = Object.keys(SCRIPT_KINDS).find((candidate) => file.toLowerCase().endsWith(candidate));
  return extension ? SCRIPT_KINDS[extension] ?? null : null;
}

/** TypeScript recovers from malformed input, so acceptance checks must inspect the parse diagnostics. */
function parsedSourceFile(file: string, source: string): ts.SourceFile | null {
  const kind = scriptKind(file);
  if (kind === null) return null;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const diagnostics = (tree as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
  return diagnostics.length === 0 ? tree : null;
}

/** Prove that a modified CSF module differs only in plays or their private dependencies. */
export function storyPlaysOnly(file: string, before: string, after: string): boolean {
  if (before === after) return false;
  const oldTree = parsedSourceFile(file, before);
  const newTree = parsedSourceFile(file, after);
  if (!oldTree || !newTree) return false;
  const oldRender = storyRenderSource(oldTree);
  return oldRender !== null && oldRender === storyRenderSource(newTree);
}

/**
 * Parses one JavaScript or TypeScript file with the compiler bundled into the
 * vibe plugin and prints its AST without comments. A null result is a proof
 * failure, never evidence that an edit is comment-only.
 */
export function commentlessAst(file: string, source: string): string | null {
  const tree = parsedSourceFile(file, source);
  if (!tree) return null;
  return ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }).printFile(tree);
}

/**
 * JSX text as JSX evaluates it: tabs are spaces, each line is trimmed at a line break, lines left empty are
 * dropped and the rest are joined by one space. Text with no line break is kept as written.
 */
function evaluatedJsxText(text: string): string {
  const lines = text.split(/\r\n|\n|\r/);
  const lastFilled = lines.reduce((last, line, index) => /[^ \t]/.test(line) ? index : last, -1);
  let value = "";
  lines.forEach((line, index) => {
    let trimmed = line.replace(/\t/g, " ");
    if (index > 0) trimmed = trimmed.replace(/^ +/, "");
    if (index < lines.length - 1) trimmed = trimmed.replace(/ +$/, "");
    if (trimmed) value += index === lastFilled ? trimmed : `${trimmed} `;
  });
  return value;
}

/** JSX children without the trivia a comment or reindent leaves: empty `{}` comment holders and the whitespace JSX discards. */
function evaluatedJsxChildren(children: ts.NodeArray<ts.JsxChild>): ts.JsxChild[] {
  const kept: ts.JsxChild[] = [];
  let text: string | null = null;
  const flush = () => {
    if (text) kept.push(ts.factory.createJsxText(text));
    text = null;
  };
  for (const child of children) {
    if (ts.isJsxExpression(child) && !child.expression) continue;
    // Each text node is evaluated on its own, then adjacent strings render as one, so a comment that splits text is seen.
    if (ts.isJsxText(child)) text = (text ?? "") + evaluatedJsxText(child.text);
    else {
      flush();
      kept.push(child);
    }
  }
  flush();
  return kept;
}

/**
 * commentlessAst with JSX evaluated too, so an added `{/* comment *\/}` child or a reindent of JSX compares
 * equal while any token, literal or rendered text change does not. Two sources with the same result differ
 * only in comments and whitespace. A null result (not JavaScript or TypeScript, or a parse error) is never
 * evidence of that.
 */
export function commentlessEvaluatedAst(file: string, source: string): string | null {
  const tree = parsedSourceFile(file, source);
  if (tree === null) return null;
  const evaluate: ts.TransformerFactory<ts.SourceFile> = (context) => {
    const visit = (node: ts.Node): ts.Node => {
      const next = ts.visitEachChild(node, visit, context);
      if (ts.isJsxElement(next)) {
        return ts.factory.updateJsxElement(next, next.openingElement, evaluatedJsxChildren(next.children), next.closingElement);
      }
      if (ts.isJsxFragment(next)) {
        return ts.factory.updateJsxFragment(next, next.openingFragment, evaluatedJsxChildren(next.children), next.closingFragment);
      }
      return next;
    };
    return (root) => ts.visitNode(root, visit) as ts.SourceFile;
  };
  const result = ts.transform(tree, [evaluate]);
  try {
    return ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }).printFile(result.transformed[0]!);
  } finally {
    result.dispose();
  }
}

/** The direct properties of each exported interface or object type, with its declaration line. */
export function exportedTypeProperties(file: string, source: string): Array<{ type: string; properties: string[]; line: number }> {
  const tree = parsedSourceFile(file, source);
  if (!tree) return [];
  return tree.statements.flatMap((node) => {
    if ((!ts.isInterfaceDeclaration(node) && !ts.isTypeAliasDeclaration(node))
      || !node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return [];
    const members = ts.isInterfaceDeclaration(node) ? node.members : ts.isTypeLiteralNode(node.type) ? node.type.members : [];
    const properties = members.filter(ts.isPropertySignature).flatMap(({ name }) => {
      if (!name) return [];
      return ts.isIdentifier(name) || ts.isStringLiteral(name) ? [name.text] : [];
    });
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    return [{ type: node.name.text, properties, line }];
  });
}

/** Whether this module declares a function parameter referencing the named type. */
export function hasParameterOfType(file: string, source: string, type: string): boolean {
  const tree = parsedSourceFile(file, source);
  if (!tree) return false;
  const names = new Set([type]);
  for (const node of tree.statements) {
    if (!ts.isImportDeclaration(node)) continue;
    const bindings = node.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const specifier of bindings.elements) {
      if (specifier.propertyName?.text === type) names.add(specifier.name.text);
    }
  }
  function references(node: ts.Node): true | undefined {
    if (ts.isTypeReferenceNode(node)) {
      const name = ts.isQualifiedName(node.typeName) ? node.typeName.right : node.typeName;
      if (names.has(name.text)) return true;
    }
    return ts.forEachChild(node, references);
  }
  function visit(node: ts.Node): true | undefined {
    if (ts.isParameter(node) && node.type && ts.isFunctionLike(node.parent) && references(node.type)) return true;
    return ts.forEachChild(node, visit);
  }
  return Boolean(visit(tree));
}

const SQL_TOKEN = /--[^\r\n]*|\/\*[\s\S]*?\*\/|\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$|'(?:''|[^'])*'|"(?:""|[^"])*"|[A-Za-z_][\w$]*|[^\s]/g;
const SQL_STATEMENT = /^(?:SELECT|INSERT|UPDATE|DELETE|MERGE)$/i;
const SQL_AFTER_PROJECTION = /^(?:FROM|INTO|WHERE|GROUP|HAVING|WINDOW|ORDER|LIMIT|OFFSET|FETCH|FOR|UNION|INTERSECT|EXCEPT|;)$/i;

/** Look for an explicit alias on the outer SELECT list, ignoring CTEs and nested expressions. */
function sqlProjectionHasAlias(text: string, member: string): boolean {
  if (!/\bselect\b/i.test(text)) return false;
  const tokens: string[] = [];
  let depth = 0;
  for (const [token] of text.matchAll(SQL_TOKEN)) {
    if (token.startsWith("--") || token.startsWith("/*")) continue;
    if (token === ")") depth -= 1;
    if (depth < 0) return false;
    if (depth === 0) tokens.push(token);
    if (token === "(") depth += 1;
  }
  if (depth !== 0 || !/^(?:WITH|SELECT)$/i.test(tokens[0] ?? "")) return false;
  const select = tokens.findIndex((token) => SQL_STATEMENT.test(token));
  if (tokens[select]?.toUpperCase() !== "SELECT") return false;
  for (let index = select + 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (SQL_AFTER_PROJECTION.test(token)) break;
    const alias = tokens[index + 1];
    if (token.toUpperCase() !== "AS" || !alias) continue;
    const name = alias.startsWith('"') ? alias.slice(1, -1).replaceAll('""', '"') : alias.toLowerCase();
    const next = tokens[index + 2];
    if (name === member && (next === undefined || next === "," || SQL_AFTER_PROJECTION.test(next))) return true;
  }
  return false;
}

/** Whether this source produces the identifier through an object literal or an aliased SQL result column. */
export function hasTypeMemberProducer(file: string, source: string, member: string): boolean {
  if (!source.toLowerCase().includes(member.toLowerCase())) return false;
  const tree = parsedSourceFile(file, source);
  if (!tree) return false;
  function isAssignmentPattern(object: ts.ObjectLiteralExpression): boolean {
    let current: ts.Node = object;
    while (ts.isParenthesizedExpression(current.parent) || ts.isArrayLiteralExpression(current.parent) ||
        ts.isPropertyAssignment(current.parent) || ts.isObjectLiteralExpression(current.parent) ||
        ts.isSpreadAssignment(current.parent) || ts.isSpreadElement(current.parent)) current = current.parent;
    const parent = current.parent;
    return (ts.isBinaryExpression(parent) && parent.left === current && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      || ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === current);
  }
  function visit(node: ts.Node): true | undefined {
    if (ts.isObjectLiteralExpression(node) && !isAssignmentPattern(node) && node.properties.some((property) =>
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
        && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === member)) return true;
    if (ts.isStringLiteralLike(node) && sqlProjectionHasAlias(node.text, member)) return true;
    if (ts.isTemplateExpression(node)
      && sqlProjectionHasAlias([node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)].join(" "), member)) return true;
    return ts.forEachChild(node, visit);
  }
  return Boolean(visit(tree));
}

function inventoryArray(node: ts.ArrayLiteralExpression): boolean {
  const words = node.elements.map((item) => ts.isStringLiteralLike(item) ? item.text : null);
  const command = words.findIndex((text) => text === "ls-tree" || text === "ls-files");
  if (command < 0) return false;
  const separator = words.indexOf("--", command + 1);
  const flags = words.slice(command + 1, separator === -1 ? undefined : separator);
  if (words[command] === "ls-tree") return flags.some((flag) => flag === "--recursive" || /^-[a-z]*r[a-z]*$/i.test(flag ?? ""));
  if (separator === -1) return true;
  return node.elements.slice(separator + 1).some((item) => {
    if (ts.isSpreadElement(item)) return true;
    const pathspec = ts.isTemplateExpression(item) ? item.head.text : ts.isStringLiteralLike(item) ? item.text : "";
    return /^(?:\.?\/?$|:(?:\(glob\))?\*\*|\*\*)/.test(pathspec) && pathspec !== "";
  });
}

function inventoryOwnerNames(tree: ts.SourceFile): Set<string> {
  const bindings = new Set<string>();
  for (const node of tree.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)
      || !node.moduleSpecifier.text.startsWith(".")
      || posix.normalize(posix.join(posix.dirname(tree.fileName), node.moduleSpecifier.text))
        !== "plugins/vibe/lib/vibe/scripts/git-inventory.mjs") continue;
    const imports = node.importClause?.namedBindings;
    if (!imports || !ts.isNamedImports(imports)) continue;
    for (const specifier of imports.elements) {
      if (!specifier.isTypeOnly && (specifier.propertyName ?? specifier.name).text === "readGitInventory") bindings.add(specifier.name.text);
    }
  }
  return bindings;
}

/** Locate recursive tree or whole-index argv that reaches a runner outside the shared inventory owner. */
export function rawGitInventoryLines(file: string, source: string): number[] | null {
  const kind = scriptKind(file);
  if (kind === null) return null;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const diagnostics = (tree as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) return null;
  const owners = inventoryOwnerNames(tree);
  const arrays: ts.ArrayLiteralExpression[] = [];
  const references = new Map<string, ts.Identifier[]>();
  const visit = (node: ts.Node): void => {
    if (ts.isArrayLiteralExpression(node) && inventoryArray(node)) arrays.push(node);
    if (ts.isIdentifier(node)) {
      const refs = references.get(node.text) ?? [];
      refs.push(node);
      references.set(node.text, refs);
      if ((ts.isVariableDeclaration(node.parent) || ts.isParameter(node.parent) || ts.isFunctionDeclaration(node.parent))
        && node.parent.name === node) owners.delete(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  const accepted = (node: ts.Node): boolean => {
    const parent = node.parent;
    return ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && owners.has(parent.expression.text)
      && parent.arguments[1] === node;
  };
  const acceptedVariable = (array: ts.ArrayLiteralExpression): boolean => {
    const declaration = array.parent;
    if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name) || declaration.initializer !== array) return false;
    let block: ts.Node = declaration;
    while (block.parent && !ts.isBlock(block) && !ts.isSourceFile(block)) block = block.parent;
    const uses = references.get(declaration.name.text)?.filter((node) => node !== declaration.name
      && node.pos >= block.pos && node.end <= block.end) ?? [];
    return uses.length > 0 && uses.every(accepted);
  };
  return [...new Set(arrays.filter((array) => !accepted(array) && !acceptedVariable(array))
    .map((array) => tree.getLineAndCharacterOfPosition(array.getStart(tree)).line + 1))];
}

/** Prove a nested compare-shaped closure can only serve as an awaited call, never a callback value. */
export function awaitedLocalCompareLines(file: string, source: string): number[] | null {
  const kind = scriptKind(file);
  if (kind === null) return null;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const diagnostics = (tree as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) return null;

  const references = new Map<string, ts.Identifier[]>();
  const declarations: Array<{ declaration: ts.VariableDeclaration; name: ts.Identifier; owner: ts.SignatureDeclaration }> = [];
  const visit = (node: ts.Node, owner: ts.SignatureDeclaration | null): void => {
    if (ts.isIdentifier(node) && /^compare[\w$]*$/.test(node.text)) {
      const sameName = references.get(node.text) ?? [];
      sameName.push(node);
      references.set(node.text, sameName);
      const declaration = node.parent;
      if (owner && ts.isVariableDeclaration(declaration) && declaration.name === node && declaration.initializer
        && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) {
        declarations.push({ declaration, name: node, owner });
      }
    }
    const scope = ts.isFunctionLike(node) ? node : owner;
    ts.forEachChild(node, (child) => visit(child, scope));
  };
  visit(tree, null);
  return declarations.flatMap(({ declaration, name, owner }) => {
    // Closures nested within the owner can still use the binding. Separate functions cannot.
    const uses = references.get(name.text)?.filter((reference) =>
      reference !== name && reference.pos >= owner.pos && reference.end <= owner.end) ?? [];
    if (uses.length === 0 || !uses.every((reference) => {
      // Node identity distinguishes the call's callee from an identifier in its arguments.
      const parent = reference.parent;
      return ts.isCallExpression(parent) && parent.expression === reference
        && ts.isAwaitExpression(parent.parent) && parent.parent.expression === parent;
    })) return [];
    return [tree.getLineAndCharacterOfPosition(declaration.getStart(tree)).line + 1];
  });
}

const TEST_RUNNERS = new Set(["node:test", "vitest", "@playwright/test"]);
type SourceSpan = { start: number; end: number };

const CASE_FUNCTIONS = new Set(["it", "test"]);
const CASE_MODIFIERS = new Set(["only", "skip", "concurrent", "todo", "fails"]);

/** Each factory wraps the case function, whose other supported modifiers are simple properties. */
function baseCaseCallee(expression: ts.Expression): ts.Expression | null {
  if (ts.isCallExpression(expression) || ts.isTaggedTemplateExpression(expression)) {
    const factory = ts.isCallExpression(expression) ? expression.expression : expression.tag;
    if (!ts.isPropertyAccessExpression(factory) || factory.name.text !== "each") return null;
    expression = factory.expression;
  }
  while (ts.isPropertyAccessExpression(expression) && CASE_MODIFIERS.has(expression.name.text)) {
    expression = expression.expression;
  }
  return expression;
}

/**
 * A qualified call must stand on its own or be explicitly returned or awaited.
 * This preserves runner namespaces and Node subtests without taking matcher values for cases.
 */
function qualifiedCaseUse(call: ts.CallExpression): boolean {
  let subject: ts.Expression = call;
  while (ts.isParenthesizedExpression(subject.parent)) subject = subject.parent;
  const parent = subject.parent;
  return ts.isExpressionStatement(parent) || ts.isAwaitExpression(parent) || ts.isVoidExpression(parent)
    || ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === subject);
}

/** The title of a proof-gate case call, or undefined when the node is not one. */
function proofCaseTitle(node: ts.Node, tree: ts.SourceFile, raw = false): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = baseCaseCallee(node.expression);
  const recognized = callee && (ts.isIdentifier(callee) ? CASE_FUNCTIONS.has(callee.text)
    : ts.isPropertyAccessExpression(callee)
      && (ts.isIdentifier(callee.expression) || callee.expression.kind === ts.SyntaxKind.ThisKeyword
        || callee.expression.kind === ts.SyntaxKind.SuperKeyword)
      && CASE_FUNCTIONS.has(callee.name.text) && qualifiedCaseUse(node));
  const argument = node.arguments[0];
  return recognized && argument ? quotedCaseTitle(argument, tree, raw) : undefined;
}

/** A concatenated title keeps its leading quoted text, as in earlier proof receipts. */
function quotedCaseTitle(argument: ts.Expression, tree: ts.SourceFile, raw: boolean): string | undefined {
  while (ts.isBinaryExpression(argument) && argument.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    argument = argument.left;
  }
  if (ts.isStringLiteralLike(argument)) return raw ? argument.getText(tree).slice(1, -1) : argument.text;
  if (ts.isTemplateExpression(argument)) return argument.getText(tree).slice(1, -1);
}

/**
 * Locate proof-gate calls with quoted titles using one-based, inclusive Git line ranges.
 * The exclusive end offset distinguishes overlapping Git lines from nested calls.
 * Use the runtime spelling of literal titles and refuse parser recovery.
 */
export function proofTestCaseSpans(
  file: string,
  source: string,
): Array<{ name: string; sourceName?: string; start: number; end: number; endOffset: number }> | null {
  const tree = parsedSourceFile(file, source);
  if (!tree) return null;
  const spans: Array<{ name: string; sourceName?: string; start: number; end: number; endOffset: number }> = [];
  // Git counts LF even when JavaScript recognizes a Unicode separator or a bare CR as a new line.
  const lineNumber = (offset: number) => source.slice(0, offset).split("\n").length;
  const visit = (node: ts.Node): void => {
    const title = proofCaseTitle(node, tree);
    if (title !== undefined) {
      const header = ts.isAwaitExpression(node.parent) || ts.isVoidExpression(node.parent) ? node.parent : node;
      const sourceName = proofCaseTitle(node, tree, true);
      spans.push({
        name: title,
        ...(sourceName !== title ? { sourceName } : {}),
        start: lineNumber(header.getStart(tree)),
        end: lineNumber(node.end - 1),
        endOffset: node.end,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return spans;
}

const SUITE_FUNCTIONS = new Set(["describe", "suite"]);
// The suite modifiers and factories of node:test, Vitest and Playwright. Anything else, such as a hook, is not a suite.
const SUITE_MODIFIERS = new Set(["only", "skip", "todo", "concurrent", "sequential", "shuffle", "serial", "parallel", "fixme", "expectFailure"]);
const SUITE_FACTORIES = new Set(["each", "for", "skipIf", "runIf"]);

/** Whether a call's function is describe or suite, or a runner's own such as test.describe, with known modifiers and factories. */
function isSuiteCallee(expression: ts.Expression): boolean {
  while (!ts.isIdentifier(expression)) {
    if (ts.isCallExpression(expression) || ts.isTaggedTemplateExpression(expression)) {
      const factory = ts.isCallExpression(expression) ? expression.expression : expression.tag;
      if (!ts.isPropertyAccessExpression(factory) || !SUITE_FACTORIES.has(factory.name.text)) return false;
      expression = factory.expression;
    } else if (ts.isPropertyAccessExpression(expression)) {
      if (SUITE_FUNCTIONS.has(expression.name.text)) return ts.isIdentifier(expression.expression);
      if (!SUITE_MODIFIERS.has(expression.name.text)) return false;
      expression = expression.expression;
    } else return false;
  }
  return SUITE_FUNCTIONS.has(expression.text);
}

/** The statement a call stands in, or null when its value is used. */
function callStatement(call: ts.Node): ts.ExpressionStatement | null {
  let node: ts.Node = call.parent;
  while (ts.isAwaitExpression(node) || ts.isVoidExpression(node) || ts.isParenthesizedExpression(node)) node = node.parent;
  return ts.isExpressionStatement(node) ? node : null;
}

/** Whether every function around the node is a suite's or a case's inline callback, so no helper, hook or method runs it. */
function outsideHelpers(node: ts.Node, tree: ts.SourceFile): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isClassStaticBlockDeclaration(parent)) return false;
    if (!ts.isFunctionLike(parent)) continue;
    const call = parent.parent;
    const inline = ts.isCallExpression(call) && call.arguments.some((argument) => argument === parent) && callStatement(call);
    if (!inline || !(isSuiteCallee(call.expression) || proofCaseTitle(call, tree) !== undefined)) return false;
  }
  return true;
}

/** The statement a case call with its own inline body stands in: what can be added, edited or removed as one case. */
function separateCase(call: ts.Node, tree: ts.SourceFile): ts.ExpressionStatement | null {
  if (!ts.isCallExpression(call) || !call.arguments.some((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument))) return null;
  const statement = callStatement(call);
  return statement && outsideHelpers(statement, tree) ? statement : null;
}

// Vitest reads these anywhere in the file, and they change how every case in it runs. It reads a module tag only right
// after `//` or `*`, so that marker counts too. A lookahead, so that one directive never takes in the next one's marker.
const ENVIRONMENT_DIRECTIVE = /(?=((?:(?:\/\/|\*)\s*)?@module-tag\s*\S*|@(?:vitest|jest)-environment(?:-options\s*.*|\s*\S*)))/g;

/**
 * The test file's syntax without its other cases: every call titled `name`, whatever encloses it, and all code outside
 * any case, with literal text and comments kept and other whitespace dropped. A case is left out only when it is a
 * statement with its own inline body outside every helper, so `return pattern.test("text")`, a shared callback and a
 * helper's own cases stay. Null when the file cannot be parsed or holds no such case.
 */
export function proofCaseSource(file: string, source: string, name: string): string | null {
  const tree = parsedSourceFile(file, source);
  if (!tree) return null;
  const own: ts.Node[] = [];
  const others: ts.Node[] = [];
  const collect = (node: ts.Node): void => {
    const title = proofCaseTitle(node, tree);
    const statement = title === undefined ? null : separateCase(node, tree);
    if (title === name) own.push(node);
    else if (statement) others.push(statement);
    ts.forEachChild(node, collect);
  };
  collect(tree);
  if (own.length === 0) return null;
  const holds = (outer: ts.Node, inner: ts.Node) => outer.pos <= inner.pos && inner.end <= outer.end;
  const left = new Set(others.filter((other) => !own.some((call) => holds(other, call) || holds(call, other))));
  // A comment above another case belongs to that case, but the file's header and its environment directives always count.
  const kept: string[] = [source.slice(0, tree.getStart(tree)).trim(), ...Array.from(source.matchAll(ENVIRONMENT_DIRECTIVE), ([, directive]) => directive ?? "")];
  const print = (node: ts.Node): void => {
    if (left.has(node)) return;
    const children = node.getChildren(tree);
    if (children.length === 0) {
      // Leading space in JSX text is rendered, so it is not trivia.
      const start = ts.isJsxText(node) ? node.pos : node.getStart(tree);
      kept.push(source.slice(node.pos, start).trim().replace(/\s+/g, " "), source.slice(start, node.end));
      return;
    }
    kept.push(`(${node.kind}`);
    children.forEach(print);
    kept.push(")");
  };
  print(tree);
  return JSON.stringify(kept.filter(Boolean));
}

function assertionSpans(tree: ts.SourceFile, body: ts.Node): SourceSpan[] {
  const bindings = new Set<string>();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || !["node:assert", "node:assert/strict", "assert", "assert/strict"].includes(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause?.name && !clause.isTypeOnly) bindings.add(clause.name.text);
  }
  const spans: SourceSpan[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
      const call = node.expression;
      const owner = ts.isPropertyAccessExpression(call.expression) ? call.expression.expression : call.expression;
      if (ts.isIdentifier(owner) && bindings.has(owner.text)) spans.push({ start: call.getStart(tree), end: call.end });
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return spans;
}

/**
 * Finds direct top-level cases under real test runner imports. Exact source spans
 * let the repair gate verify a moved declaration without normalizing assertions.
 * The expectation comparison also opts into Node cases with an options argument.
 */
export function topLevelTestCases(
  file: string,
  source: string,
  includeAssertions = false,
  { includeNodeOptions = false } = {},
): Array<SourceSpan & { name: string; runner: string; assertions?: SourceSpan[] }> | null {
  const tree = parsedSourceFile(file, source);
  if (!tree) return null;
  const bindings = new Map<string, string>();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const runner = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly || !TEST_RUNNERS.has(runner)) continue;
    if (runner === "node:test" && clause.name) bindings.set(clause.name.text, `${runner}:test`);
    if (!clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
    for (const specifier of clause.namedBindings.elements) {
      const name = (specifier.propertyName ?? specifier.name).text;
      if (!specifier.isTypeOnly && CASE_FUNCTIONS.has(name)) bindings.set(specifier.name.text, `${runner}:${name}`);
    }
  }
  return tree.statements.flatMap((statement) => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return [];
    const call = statement.expression;
    if (!ts.isIdentifier(call.expression) || call.questionDotToken) return [];
    const runner = bindings.get(call.expression.text);
    const withOptions = includeNodeOptions && runner?.startsWith("node:test:") && call.arguments.length === 3;
    const title = call.arguments[0];
    const callback = call.arguments[withOptions ? 2 : 1];
    if (!runner || !title || !ts.isStringLiteral(title) || !withOptions && call.arguments.length !== 2
      || !callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return [];
    return [{ name: title.text, runner, start: statement.getStart(tree), end: statement.end,
      ...(includeAssertions ? { assertions: assertionSpans(tree, callback.body) } : {}) }];
  });
}

const isAssertionName = (name: string): boolean => /^(?:expect|assert)/.test(name);

/** The source tokens of a node, so that only whitespace and comments between tokens are ignored. */
function tokenText(node: ts.Node, tree: ts.SourceFile, omit?: ts.Node): string {
  if (node === omit) return "";
  const children = node.getChildren(tree);
  if (children.length === 0) return ts.isJsxText(node) ? node.getFullText(tree) : node.getText(tree);
  return children.map((child) => tokenText(child, tree, omit)).filter(Boolean).join("\u0000");
}

/** The identifier a chain of calls and property reads starts from. */
function rootName(node: ts.Node): string | undefined {
  let root = node;
  while (ts.isCallExpression(root) || ts.isPropertyAccessExpression(root)) root = root.expression;
  return ts.isIdentifier(root) ? root.text : undefined;
}

/** The names a scope itself declares, excluding those of the scopes inside it. */
function declaredNames(scope: ts.Node): string[] {
  const bound = (name: ts.BindingName): string[] => ts.isIdentifier(name) ? [name.text]
    : name.elements.flatMap((element) => ts.isOmittedExpression(element) ? [] : bound(element.name));
  if (ts.isFunctionLike(scope)) return scope.parameters.flatMap(({ name }) => bound(name));
  if (ts.isCatchClause(scope)) return scope.variableDeclaration ? bound(scope.variableDeclaration.name) : [];
  if (!ts.isSourceFile(scope) && !ts.isBlock(scope) && !ts.isCaseOrDefaultClause(scope)) return [];
  return scope.statements.flatMap((statement) => {
    if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.flatMap(({ name }) => bound(name));
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) return statement.name ? [statement.name.text] : [];
    const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
    const named = clause?.namedBindings;
    return [...(clause?.name ? [clause.name.text] : []),
      ...(named ? ts.isNamespaceImport(named) ? [named.name.text] : named.elements.map(({ name }) => name.text) : [])];
  });
}

/** How many of the scopes around an assertion declare each name it reads. One more than before means a new meaning. */
function nameScopes(assertion: ts.Node): Map<string, number> {
  const scopes = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) scopes.set(node.text, 0);
    ts.forEachChild(node, visit);
  };
  visit(assertion);
  for (let scope = assertion.parent; scope; scope = scope.parent) {
    for (const name of new Set(declaredNames(scope))) {
      const count = scopes.get(name);
      if (count !== undefined) scopes.set(name, count + 1);
    }
  }
  return scopes;
}

/** The calls and writes that a case makes before an assertion, leaving out the assertions themselves. */
function actionsBefore(assertion: ts.Node, tree: ts.SourceFile): string[] {
  let scope: ts.Node = assertion;
  while (scope.parent && !(ts.isCallExpression(scope.parent) && proofCaseTitle(scope.parent, tree) !== undefined)) scope = scope.parent;
  const actions: string[] = [];
  const visit = (node: ts.Node): void => {
    if (node.end <= assertion.getStart(tree)) {
      const acts = ts.isCallExpression(node) ? !isAssertionName(rootName(node) ?? "")
        : ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node) || ts.isDeleteExpression(node) || ts.isPostfixUnaryExpression(node)
          || ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)
          || ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
            && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
      if (acts) actions.push(tokenText(node, tree));
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return actions;
}

/** Whether `items` holds every one of `wanted`, counting copies. */
function holdsAll(items: string[], wanted: string[]): boolean {
  const left = [...items];
  return wanted.every((item) => {
    const index = left.indexOf(item);
    if (index >= 0) left.splice(index, 1);
    return index >= 0;
  });
}

/** Whether a node, outside its nested functions, can leave the enclosing test early or mark it skipped. */
function canLeaveTest(node: ts.Node): boolean {
  const visit = (child: ts.Node, loops: number, switches: number): boolean => {
    if (ts.isFunctionLike(child) || ts.isClassLike(child)) return false;
    if (ts.isReturnStatement(child)) return true;
    if (ts.isContinueStatement(child)) return child.label !== undefined || loops === 0;
    if (ts.isBreakStatement(child)) return child.label !== undefined || loops + switches === 0;
    if (ts.isCallExpression(child)) {
      const callee = child.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
      if (["skip", "todo", "fixme", "exit"].includes(name)) return true;
      // A runner's fail marks the test as expected to fail; assert.fail and expect.fail fail it as usual.
      if (name === "fail" && /^(?:test|it|testInfo)$/.test(rootName(callee) ?? "")) return true;
    }
    if ((ts.isWhileStatement(child) || ts.isDoStatement(child)) && child.expression.kind === ts.SyntaxKind.TrueKeyword
      || ts.isForStatement(child) && !child.condition) return true;
    const inLoop = ts.isIterationStatement(child, false) ? 1 : 0;
    const inSwitch = ts.isSwitchStatement(child) ? 1 : 0;
    return ts.forEachChild(child, (next) => visit(next, loops + inLoop, switches + inSwitch)) ?? false;
  };
  return visit(node, 0, 0);
}

/** A catch that always throws again, so the assertion inside its try still fails the test. */
function rethrows(clause: ts.CatchClause): boolean {
  const last = clause.block.statements.at(-1);
  return last !== undefined && ts.isThrowStatement(last) && !clause.block.statements.some(canLeaveTest);
}

type PlacedAssertion = SourceSpan & { key: string; guards: string; exits: string[]; actions: string[]; scopes: Map<string, number> };

/**
 * Where an assertion stands: its named suites and case, whatever around it decides if and how often it runs, and the
 * earlier statements that could leave the test before it. Null outside a named case.
 */
function assertionPlace(assertion: ts.Node, tree: ts.SourceFile): { name: string; guards: string; exits: string[] } | null {
  const names: string[] = [];
  const guards: string[] = [];
  const exits: string[] = [];
  let inCase = false;
  for (let node = assertion, parent = node.parent; parent; node = parent, parent = parent.parent) {
    if (ts.isSourceFile(parent) || ts.isBlock(parent) || ts.isCaseOrDefaultClause(parent)) {
      for (const sibling of parent.statements) {
        if (sibling === node) break;
        if (canLeaveTest(sibling)) exits.push(tokenText(sibling, tree));
      }
    }
    if (ts.isSourceFile(parent)) break;
    if (ts.isBlock(parent) || ts.isExpressionStatement(parent)) continue;
    if (ts.isTryStatement(parent)) {
      const swallowed = node === parent.tryBlock && parent.catchClause !== undefined && !rethrows(parent.catchClause);
      const replaced = node !== parent.finallyBlock && parent.finallyBlock !== undefined && canLeaveTest(parent.finallyBlock);
      if (swallowed || replaced) guards.push("try");
      continue;
    }
    if (ts.isCallExpression(parent) && ts.isFunctionLike(node)) {
      const titled = proofCaseTitle(parent, tree) !== undefined;
      if ((titled || isSuiteCallee(parent.expression)) && callStatement(parent)) {
        names.push(tokenText(parent, tree, node));
        inCase ||= titled;
        continue;
      }
    }
    // The case's own callback says nothing more than its name; every other wrapper must stay the same.
    if (ts.isFunctionLike(parent) && ts.isCallExpression(parent.parent)
      && (proofCaseTitle(parent.parent, tree) !== undefined || isSuiteCallee(parent.parent.expression))) {
      // The runner calls the callback but never steps through a generator.
      if (ts.isFunctionExpression(parent) && parent.asteriskToken) guards.push("generator");
      continue;
    }
    guards.push(`${parent.kind} ${tokenText(parent, tree, node)}`);
  }
  return inCase ? { name: names.join("\u0001"), guards: guards.join("\u0001"), exits } : null;
}

/** Each complete assertion statement in a named case, awaited or returned as written. */
function placedAssertions(tree: ts.SourceFile): PlacedAssertion[] {
  const found: PlacedAssertion[] = [];
  const cases = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    const statement = ts.isExpressionStatement(node) || ts.isReturnStatement(node) ? node : null;
    let root = statement?.expression;
    if (root && ts.isAwaitExpression(root)) root = root.expression;
    const called = root && ts.isCallExpression(root);
    while (root && (ts.isCallExpression(root) || ts.isPropertyAccessExpression(root))) root = root.expression;
    if (statement && called && root && ts.isIdentifier(root) && isAssertionName(root.text)) {
      const place = assertionPlace(statement, tree);
      if (place) {
        found.push({ start: statement.getStart(tree), end: statement.end,
          key: `${place.name}\u0001${tokenText(statement, tree).replace(/\u0000;$/, "")}`, guards: place.guards, exits: place.exits,
          actions: actionsBefore(statement, tree), scopes: nameScopes(statement) });
      }
      return;
    }
    if (proofCaseTitle(node, tree) !== undefined && ts.isCallExpression(node)) {
      const callback = node.arguments.find((argument) => ts.isFunctionLike(argument));
      const names = [tokenText(node, tree, callback)];
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (ts.isCallExpression(parent) && (proofCaseTitle(parent, tree) !== undefined || isSuiteCallee(parent.expression))) {
          names.push(tokenText(parent, tree, parent.arguments.find((argument) => ts.isFunctionLike(argument))));
        }
      }
      const name = names.join("\u0001");
      cases.set(name, (cases.get(name) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  // Two cases with one name cannot show which of them kept the assertion.
  return found.filter(({ key }) => ![...cases].some(([name, count]) => count > 1 && key.startsWith(`${name}\u0001`)));
}

/**
 * The assertions of `before` that `after` keeps word for word in the same uniquely named case, wherever they moved,
 * as spans of `before`. Copies pair one to one. It does not count as kept in a new place where it might not run, where
 * its failure is swallowed, where a name it reads means something else, or ahead of an action it used to follow.
 */
export function keptAssertionSpans(beforeFile: string, before: string, afterFile: string, after: string): SourceSpan[] {
  const oldTree = parsedSourceFile(beforeFile, before);
  const newTree = parsedSourceFile(afterFile, after);
  if (!oldTree || !newTree) return [];
  const available = placedAssertions(newTree);
  return placedAssertions(oldTree).flatMap(({ start, end, key, guards, exits, actions, scopes }) => {
    const index = available.findIndex((next) => next.key === key && next.guards === guards
      && next.exits.every((exit) => exits.includes(exit)) && holdsAll(next.actions, actions)
      && [...next.scopes].every(([name, count]) => count <= (scopes.get(name) ?? 0)));
    if (index < 0) return [];
    available.splice(index, 1);
    return [{ start, end }];
  });
}

const ASSERT_MODULE = /^(?:node:)?assert(?:\/strict)?$/;

/** Spans of import declarations, with each assertion they bind: its local name, and the name and module it comes from. */
export function importSpans(file: string, source: string): Array<SourceSpan & { assertions: Array<{ local: string; from: string }> }> {
  const tree = parsedSourceFile(file, source);
  if (!tree) return [];
  return tree.statements.filter(ts.isImportDeclaration).map((statement) => {
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    const module = statement.moduleSpecifier.getText(tree).slice(1, -1);
    const names: Array<[imported: string, local: string]> = [
      ...(clause?.name ? [["default", clause.name.text] as [string, string]] : []),
      ...(bindings && ts.isNamespaceImport(bindings) ? [["*", bindings.name.text] as [string, string]] : []),
      ...(bindings && ts.isNamedImports(bindings)
        ? bindings.elements.map((element): [string, string] => [(element.propertyName ?? element.name).text, element.name.text]) : []),
    ];
    return { start: statement.getStart(tree), end: statement.end,
      assertions: names.filter((pair) => ASSERT_MODULE.test(module) || pair.some((name) => name === "expect" || name === "assert"))
        .map(([imported, local]) => ({ local, from: `${imported} ${module}` })) };
  });
}

/** Real comment trivia, excluding comment-like text in JSX, strings and templates. */
export function sourceComments(file: string, source: string): string[] | null {
  const kind = scriptKind(file);
  if (kind === null) return null;
  const variant = kind === ts.ScriptKind.TSX || kind === ts.ScriptKind.JSX ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, source);
  const comments: string[] = [];
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      comments.push(scanner.getTokenText());
    }
  }
  return comments;
}

/** Locate fixed waits in executable test code and identify adjacent mouse holds. */
export function fixedTestWaits(file: string, source: string): (SourceSpan & { kind: "fixed-wait" | "fixed-hold" })[] {
  const kind = scriptKind(file);
  if (kind === null) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const waits: (SourceSpan & { kind: "fixed-wait" | "fixed-hold" })[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "waitForTimeout" && node.arguments.length > 0) {
      const statement = ts.isAwaitExpression(node.parent) ? node.parent.parent : node.parent;
      const block = statement.parent;
      const index = ts.isBlock(block) ? block.statements.findIndex(item => item === statement) : -1;
      // Adjacent edges of a gesture establish the hold within the same block.
      const before = ts.isBlock(block) && index > 0 ? block.statements[index - 1]?.getText(tree) : "";
      const after = ts.isBlock(block) && index >= 0 ? block.statements[index + 1]?.getText(tree) : "";
      const receiver = /^await\s+(\w+(?:\.\w+)*)\.mouse\.down\(/.exec(before ?? "")?.[1];
      const hold = receiver && after?.startsWith(`await ${receiver}.mouse.up(`);
      waits.push({ start: node.getStart(tree), end: node.end, kind: hold ? "fixed-hold" : "fixed-wait" });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return waits;
}

/** The text of each string literal and template part, excluding template expressions; null when the file does not parse. */
export function literalTextSpans(file: string, source: string): SourceSpan[] | null {
  const kind = scriptKind(file);
  if (kind === null) return null;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const diagnostics = (tree as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) return null;
  const spans: SourceSpan[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      spans.push({ start: node.getStart(tree), end: node.end });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return spans;
}

/**
 * Returns whether a named module-level export is an exact constant-null function or arrow.
 * A parse failure returns null so callers fail closed instead of trusting lexical scope guesses.
 */
export function moduleExportReturnsOnlyNull(file: string, source: string, name: string): boolean | null {
  const kind = scriptKind(file);
  if (kind === null) return null;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const diagnostics = (tree as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) return null;
  const exported = (node: ts.Node) => ts.canHaveModifiers(node)
    && ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
  let dynamicWrite = false;
  const findEval = (node: ts.Node): void => {
    if (dynamicWrite) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "eval") dynamicWrite = true;
    else ts.forEachChild(node, findEval);
  };
  findEval(tree);
  if (dynamicWrite) return false;
  const targetNames = (node: ts.Node): boolean => {
    if (ts.isIdentifier(node)) return node.text === name;
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return false;
    if (ts.isShorthandPropertyAssignment(node)) return node.name.text === name;
    let found = false;
    ts.forEachChild(node, (child) => { if (!found && targetNames(child)) found = true; });
    return found;
  };
  const reassigned = () => {
    let found = false;
    const visit = (node: ts.Node): void => {
      if (found) return;
      if (ts.isBinaryExpression(node) && targetNames(node.left)
        && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
        && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) found = true;
      else if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && targetNames(node.initializer)) found = true;
      else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && targetNames(node.operand)) found = true;
      else ts.forEachChild(node, visit);
    };
    visit(tree);
    return found;
  };
  const matches: boolean[] = [];
  for (const statement of tree.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)
      && statement.exportClause.elements.some((element) => element.name.text === name)) {
      matches.push(false);
      continue;
    }
    if (ts.isFunctionDeclaration(statement) && exported(statement) && statement.name?.text === name) {
      const body = statement.body?.statements;
      const only = body?.[0];
      matches.push(!reassigned() && body?.length === 1 && only !== undefined && ts.isReturnStatement(only)
        && only.expression?.kind === ts.SyntaxKind.NullKeyword);
      continue;
    }
    if (!ts.isVariableStatement(statement) || !exported(statement)) continue;
    if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name || !declaration.initializer) continue;
      matches.push(!reassigned() && ts.isArrowFunction(declaration.initializer)
        && declaration.initializer.body.kind === ts.SyntaxKind.NullKeyword);
    }
  }
  return matches.length === 1 && matches[0] === true;
}

/** Resolve one real module-level named import, excluding comment and string lookalikes. */
export function moduleNamedImport(
  file: string,
  source: string,
  localName: string,
): { imported: string; specifier: string } | null {
  const kind = scriptKind(file);
  if (kind === null) return null;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const diagnostics = (tree as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) return null;
  let shadowed = false;
  const bindingNames = (node: ts.BindingName): boolean => ts.isIdentifier(node)
    ? node.text === localName : node.elements.some((element) => !ts.isOmittedExpression(element)
      && bindingNames(element.name));
  const findShadow = (node: ts.Node): void => {
    if (shadowed) return;
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
      || ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name?.text === localName) shadowed = true;
    else if ((ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) && node.name.text === localName) shadowed = true;
    else if (ts.isImportEqualsDeclaration(node) && node.name.text === localName) shadowed = true;
    else if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && bindingNames(node.name)) shadowed = true;
    else ts.forEachChild(node, findShadow);
  };
  findShadow(tree);
  if (shadowed) return null;
  const imports: Array<{ imported: string; specifier: string }> = [];
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.importClause?.name?.text === localName) return null;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings) && bindings.name.text === localName) return null;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (element.name.text === localName) {
        imports.push({ imported: element.propertyName?.text ?? element.name.text, specifier: statement.moduleSpecifier.text });
      }
    }
  }
  return imports.length === 1 ? imports[0]! : null;
}

/** Compare two snippets while permitting changes only to numeric `width:` property values. */
function propertyName(node: ts.PropertyName | undefined): string | null {
  return node && (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) ? node.text : null;
}

function callParts(expression: ts.Expression): string[] {
  if (ts.isIdentifier(expression)) return [expression.text];
  if (ts.isPropertyAccessExpression(expression)) return [...callParts(expression.expression), expression.name.text];
  if (ts.isCallExpression(expression)) return callParts(expression.expression);
  return [];
}

function pageViewportCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "page"
    && node.expression.name.text === "setViewportSize";
}

function viewportCallInfo(call: ts.CallExpression): { width: number; position: number } | null {
  const argument = call.arguments[0];
  if (!argument || !ts.isObjectLiteralExpression(argument)) return null;
  const properties = argument.properties;
  const widthProperties = properties.filter((item): item is ts.PropertyAssignment =>
    ts.isPropertyAssignment(item) && propertyName(item.name) === "width");
  const widthDefinitions = properties.filter((item) =>
    (ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item)
      || ts.isGetAccessorDeclaration(item) || ts.isSetAccessorDeclaration(item) || ts.isMethodDeclaration(item))
    && propertyName(item.name) === "width");
  const ambiguous = properties.some((item) => ts.isSpreadAssignment(item)
    || "name" in item && item.name !== undefined && ts.isComputedPropertyName(item.name))
    || widthDefinitions.length !== 1;
  const width = widthProperties.length === 1 ? widthProperties[0] : undefined;
  return !ambiguous && width && ts.isNumericLiteral(width.initializer)
    ? { width: Number(width.initializer.text), position: width.initializer.getStart() } : null;
}

function statementViewportCall(statement: ts.Statement): ts.CallExpression | null {
  if (!ts.isExpressionStatement(statement)) return null;
  if (!ts.isAwaitExpression(statement.expression)) return null;
  return pageViewportCall(statement.expression.expression) ? statement.expression.expression : null;
}

function directExpectSpan(statement: ts.Statement): { start: number; end: number } | null {
  if (!ts.isExpressionStatement(statement)) return null;
  const expression = ts.isAwaitExpression(statement.expression) ? statement.expression.expression : statement.expression;
  if (!ts.isCallExpression(expression) || !ts.isPropertyAccessExpression(expression.expression)
    || !/^to[A-Z]/.test(expression.expression.name.text)) return null;
  const expectRoot = (node: ts.Expression): ts.CallExpression | null => {
    if (ts.isPropertyAccessExpression(node)) return expectRoot(node.expression);
    if (!ts.isCallExpression(node)) return null;
    if (ts.isIdentifier(node.expression)) return node.expression.text === "expect" ? node : null;
    return ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "expect"
      && node.expression.name.text === "soft" ? node : null;
  };
  const root = expectRoot(expression.expression.expression);
  return root ? { start: root.getStart(), end: expression.getEnd() } : null;
}

function safeLiteral(node: ts.Expression): boolean {
  if (ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
    || ts.isRegularExpressionLiteral(node) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword,
      ts.SyntaxKind.NullKeyword].includes(node.kind)) return true;
  if (ts.isParenthesizedExpression(node)) return safeLiteral(node.expression);
  if (ts.isPrefixUnaryExpression(node)) return safeLiteral(node.operand);
  if (ts.isArrayLiteralExpression(node)) return node.elements.every((element) =>
    !ts.isSpreadElement(element) && safeLiteral(element));
  if (ts.isObjectLiteralExpression(node)) return node.properties.every((property) =>
    ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name) && safeLiteral(property.initializer));
  return false;
}

function safeLocator(node: ts.Expression): boolean {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  if (!/^(?:locator|getBy(?:Role|Text|LabelText|TestId|PlaceholderText|AltText|Title|DisplayValue))$/.test(node.expression.name.text)) return false;
  const receiver = node.expression.expression;
  return node.arguments.every(safeLiteral) && (ts.isIdentifier(receiver) && receiver.text === "page"
    || ts.isCallExpression(receiver) && safeLocator(receiver));
}

function safePrelude(statement: ts.Statement): boolean {
  return ts.isVariableStatement(statement) && statement.declarationList.declarations.every((declaration) =>
    ts.isIdentifier(declaration.name) && declaration.initializer !== undefined
    && (safeLiteral(declaration.initializer) || safeLocator(declaration.initializer)));
}

function viewportCallCount(node: ts.Node): number {
  let count = 0;
  const visit = (child: ts.Node): void => {
    if (pageViewportCall(child)) count += 1;
    ts.forEachChild(child, visit);
  };
  visit(node);
  return count;
}

/** Module/test callback ranges whose own parsed body establishes responsive intent and viewport setup. */
export function responsiveTestRanges(
  file: string,
  source: string,
): Array<{ start: number; end: number; caseName: string; setupText: string }> | null {
  const kind = scriptKind(file);
  if (kind === null) return null;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const diagnostics = (tree as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) return null;
  const ranges: Array<{ start: number; end: number; caseName: string; setupText: string }> = [];
  const fileResponsive = /(?:narrow|mobile)/i.test(file);
  const walk = (node: ts.Node, suiteResponsive: boolean): void => {
    ts.forEachChild(node, (child) => {
      if (!ts.isCallExpression(child)) { walk(child, suiteResponsive); return; }
      const parts = callParts(child.expression);
      const root = parts[0] ?? null;
      const callback = child.arguments.find((argument): argument is ts.ArrowFunction | ts.FunctionExpression =>
        ts.isArrowFunction(argument) || ts.isFunctionExpression(argument));
      const titleNode = child.arguments.find((argument) => ts.isStringLiteral(argument)
        || ts.isNoSubstitutionTemplateLiteral(argument));
      const title = titleNode && (ts.isStringLiteral(titleNode) || ts.isNoSubstitutionTemplateLiteral(titleNode))
        ? titleNode.text : "";
      if ((root === "describe" || root === "test" && parts.includes("describe")) && callback) {
        walk(callback.body, suiteResponsive || fileResponsive || /(?:narrow|mobile)/i.test(title));
        return;
      }
      if (["it", "test"].includes(root ?? "") && callback) {
        const body = ts.isBlock(callback.body) ? callback.body : null;
        const setupStatements = body?.statements.map((statement, index) => ({ statement, index, call: statementViewportCall(statement) }))
          .filter((entry): entry is { statement: ts.Statement; index: number; call: ts.CallExpression } => entry.call !== null) ?? [];
        const setup = setupStatements.length === 1 ? setupStatements[0] : undefined;
        const info = setup ? viewportCallInfo(setup.call) : null;
        if ((fileResponsive || suiteResponsive || /(?:narrow|mobile)/i.test(title)) && body && setup && info
          && setup.index === 0 && info.width <= 600 && viewportCallCount(body) === 1) {
          for (const statement of body.statements.slice(setup.index + 1)) {
            const assertion = directExpectSpan(statement);
            if (!assertion) {
              if (safePrelude(statement)) continue;
              break;
            }
            ranges.push({ start: assertion.start, end: assertion.end, caseName: title || "responsive test",
              setupText: setup.statement.getText(tree) });
          }
        }
        return;
      }
      walk(child, suiteResponsive);
    });
  };
  walk(tree, false);
  return ranges;
}

/** Exact argument span for the expect/expect.soft call that starts at one matcher position. */
export function expectArgumentSpan(
  file: string,
  source: string,
  matcherStart: number,
): { start: number; end: number } | null {
  const kind = scriptKind(file);
  if (kind === null) return null;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const diagnostics = (tree as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) return null;
  let span: { start: number; end: number } | null = null;
  const visit = (node: ts.Node): void => {
    if (span) return;
    if (ts.isCallExpression(node) && node.getStart(tree) === matcherStart) {
      const direct = ts.isIdentifier(node.expression) && node.expression.text === "expect";
      const soft = ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "expect"
        && node.expression.name.text === "soft";
      const argument = node.arguments[0];
      if ((direct || soft) && argument) {
        span = { start: argument.getStart(tree), end: argument.getEnd() };
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return span;
}

function viewportWidthSnapshot(source: string): { widths: number[]; fingerprint: string } | null {
  const wrapped = `function proof() {\n${source}\n}`;
  const tree = ts.createSourceFile("responsive-proof.ts", wrapped, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const diagnostics = (tree as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) return null;
  const positions = new Set<number>();
  const widths: number[] = [];
  let invalid = false;
  const visit = (node: ts.Node): void => {
    if (pageViewportCall(node)) {
      const info = viewportCallInfo(node);
      if (info) {
        positions.add(info.position);
        widths.push(info.width);
      } else invalid = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  if (invalid) return null;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, wrapped);
  const tokens: Array<{ kind: ts.SyntaxKind; text: string }> = [];
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    tokens.push({ kind: token, text: positions.has(scanner.getTokenPos()) ? "<viewport-width>" : scanner.getTokenText() });
  }
  return { widths, fingerprint: JSON.stringify(tokens) };
}

/** Exact viewport-width mutation: only owned numeric viewport widths may differ. */
export function viewportWidthMutation(before: string, after: string): boolean | null {
  const oldSnapshot = viewportWidthSnapshot(before);
  const newSnapshot = viewportWidthSnapshot(after);
  if (!oldSnapshot || !newSnapshot) return null;
  return oldSnapshot.widths.length > 0 && oldSnapshot.widths.length === newSnapshot.widths.length
    && oldSnapshot.widths.every((width) => width <= 600)
    && newSnapshot.widths.every((width) => width >= 768)
    && oldSnapshot.fingerprint === newSnapshot.fingerprint;
}
