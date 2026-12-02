// Which shell script files a Bash command names, where each one is given the
// directory changes before it, and whether the command executes it.

import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandPrefix, commandSegments } from "./command-segments.mjs";

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const SOURCES = new Set([".", "source"]);
const CHDIR = new Set(["cd", "pushd"]);
// Shell words before the command they run.
const OPENERS = new Set(["!", "coproc", "eval", "trap", "{", "if", "while", "until"]);
// Programs that run the command in their own arguments, or a script a wrapper file of theirs runs.
const LAUNCHERS = new Set(["node", "bun", "deno", "npx", "tsx", "python", "python3", "timeout", "gtimeout", "nice", "ionice", "stdbuf",
  "caffeinate", "setsid", "xargs", "flock", "lockf", "parallel", "bunx", "uvx"]);
// Programs that run a command only after one of these words.
const LAUNCH_WORDS = new Map([["find", /^-(?:exec|execdir|ok|okdir)$/],
  ...["npm", "pnpm", "yarn", "uv", "poetry"].map((name) => [name, /^(?:exec|dlx|x|run)$/])]);
const SHELL_VALUED = /^(?:--rcfile|--init-file|[-+][A-Za-z]*[oO][A-Za-z]*)$/;
const NAME = String.raw`[A-Za-z_][A-Za-z0-9_]*`;
const VARIABLE = new RegExp(String.raw`\$(?:\{(${NAME})\}|(${NAME}))`, "g");
const EXPORTED = new RegExp(`^(${NAME})=(.*)$`, "s");
// What the shell could still expand in a path after its known variables and ~ are replaced.
const UNEXPANDED = /[$`*?[\]{}]|^~/;
const MAX_DIRECTORIES = 64;
const UNKNOWN = null;

/** How a script word is used: run directly, read by a shell, handed to a launcher, or only named. */
export const ScriptUse = Object.freeze({ Direct: "direct", Interpreted: "interpreted", Launched: "launched", Named: "named" });

/**
 * Each `.sh` word of each segment: `{ word, use, files, resolved, session }`. `files` are the existing files it can be,
 * `resolved` is false when the shell may read another path than those, and `session` is the file it names from `cwd`,
 * whatever directory the command moved to.
 * `slotCommandAt(words)` gives the index of the command a slot wrapper call runs, or -1.
 */
export function scriptOperands(command, { cwd, home = os.homedir(), slotCommandAt = () => -1 }) {
  const session = [cwd];
  const directories = new Map([["root", session]]);
  const variables = new Map([["HOME", home]]);
  const operands = [];
  for (const segment of commandSegments(command, { expandShellPayloads: true })) {
    const { scope, remote, words, chdir } = { ...segment, ...executed(segment) };
    let from = currentDirectories(directories, scope);
    if (chdir !== undefined) from = moved(from, chdir, variables, home);
    const uses = scriptUses(words, slotCommandAt(words));
    for (let index = 0; index < words.length; index += 1) {
      if (!words[index].endsWith(".sh")) continue;
      const word = words[index];
      const use = uses.get(index) ?? ScriptUse.Named;
      const operand = { word, use, ...located(word, from, variables, home, remote), session: [path.resolve(cwd, word)].filter(isFile) };
      // With no directory change, a file that is not there runs nothing. After one, it may be in another directory.
      if (from === session && expanded(word, variables, home) !== UNKNOWN) operand.resolved = true;
      // The shell finds a bare command name on PATH; only a shell's own operand is a path without a slash.
      if (use !== ScriptUse.Interpreted && !word.includes("/")) operand.resolved = true;
      operands.push(operand);
    }
    if (words.length === 0 || words[0] === "export") recordVariables(variables, segment, home);
    if (CHDIR.has(words[0]) && !segment.unreachable && !segment.background) {
      const to = moved(from, chdirTarget(words, home), variables, home);
      directories.set(scope, segment.conditional ? capped([...from, ...to]) : to);
    } else if (words[0] === "popd") {
      directories.set(scope, [UNKNOWN]);
    }
  }
  return operands;
}

/** A segment's words from the program it runs, past keywords, wrappers and assignments, and where a wrapper moves it. */
function executed({ words, chdir }) {
  const prefix = commandPrefix(words);
  const skip = prefix.index || (words[0] === "coproc" && words[2] === "{" ? 2 : Number(OPENERS.has(words[0])));
  return skip ? executed({ words: words.slice(skip), chdir: prefix.chdir ?? chdir }) : { words, chdir };
}

/** The directories `scope` may be in: its own, or the nearest enclosing scope's. */
function currentDirectories(directories, scope) {
  for (let at = scope; ; at = at.slice(0, at.lastIndexOf("/"))) {
    if (directories.has(at)) return directories.get(at);
  }
}

function moved(from, target, variables, home) {
  const to = expanded(target, variables, home);
  if (to === UNKNOWN) return [UNKNOWN];
  return capped(from.map((directory) => (path.isAbsolute(to) ? to : directory === UNKNOWN ? UNKNOWN : path.resolve(directory, to))));
}

function capped(directories) {
  const unique = [...new Set(directories)];
  return unique.length > MAX_DIRECTORIES ? [UNKNOWN] : unique;
}

/** The directory a cd or pushd names; null when only the running shell knows it (`cd -`, a bare pushd, a stack entry). */
function chdirTarget(words, home) {
  const targets = words.slice(1).filter((word) => !/^-[A-Za-z]+$|^--$/.test(word));
  if (targets.length === 0) return words[0] === "cd" ? home : UNKNOWN;
  return targets.length > 1 || /^[-+]\d*$/.test(targets[0]) ? UNKNOWN : targets[0];
}

/** `word` with `~` and the variables this command set replaced; null when the shell may still expand it. */
function expanded(word, variables, home) {
  if (word === UNKNOWN) return UNKNOWN;
  const text = word.replace(/^~(?=\/|$)/, () => home).replace(VARIABLE, (match, braced, bare) => variables.get(braced ?? bare) ?? match);
  return UNEXPANDED.test(text) ? UNKNOWN : text;
}

/** Records a segment's assignments. A name assigned twice, or from a substitution, has no known value. */
function recordVariables(variables, segment, home) {
  const assigned = [...Object.entries(segment.env), ...segment.words.flatMap((word) => {
    const match = EXPORTED.exec(word);
    return match ? [[match[1], match[2]]] : [];
  })];
  for (const [name, value] of assigned) {
    const known = segment.hasSubstitution || segment.appended?.includes(name) || variables.has(name) && name !== "HOME"
      ? UNKNOWN : expanded(value, variables, home);
    variables.set(name, known);
  }
}

/** How a segment runs each of its script words, by index. */
function scriptUses(words, slotCommand) {
  const uses = new Map();
  if (words.length === 0) return uses;
  const program = path.basename(words[0]);
  const launched = LAUNCHERS.has(program) ? 1 : words.findIndex((word) => LAUNCH_WORDS.get(program)?.test(word));
  if (launched > 0) for (let index = launched; index < words.length; index += 1) uses.set(index, ScriptUse.Launched);
  // After a wrapper's option that is not read here, any word may be the program.
  const unread = words[0].startsWith("-");
  for (const index of unread ? words.keys() : [0, slotCommand]) if (index >= 0) uses.set(index, ScriptUse.Direct);
  if (SOURCES.has(program)) uses.set(1, ScriptUse.Interpreted);
  for (const start of SHELLS.has(program) ? [0] : unread || launched > 0 || slotCommand >= 0 ? words.keys() : []) {
    if (!SHELLS.has(path.basename(words[start]))) continue;
    const operand = shellOperand(words, start);
    if (operand >= 0) uses.set(operand, words.slice(start, operand).some((word) => /^-[A-Za-z]*c/.test(word)) ? ScriptUse.Direct : ScriptUse.Interpreted);
  }
  return uses;
}

/** The index of the script file the shell at `start` executes, or of its `-c` string; -1 when it only parses (`-n`). */
function shellOperand(words, start) {
  let index = start + 1;
  while (/^[-+]/.test(words[index] ?? "")) {
    const option = words[index++];
    if (/^-[A-Za-z]*n/.test(option)) return -1;
    if (SHELL_VALUED.test(option)) index += 1;
  }
  return index < words.length ? index : -1;
}

/** The files `word` can be. A remote command's files are on the other machine, so only a local file of that name is read. */
function located(word, from, variables, home, remote) {
  const text = expanded(word, variables, home);
  if (text === UNKNOWN) return { files: [], resolved: remote };
  if (path.isAbsolute(text)) return { files: [text].filter(isFile), resolved: true };
  const known = from.filter((directory) => directory !== UNKNOWN);
  const files = known.map((directory) => path.resolve(directory, text)).filter(isFile);
  return { files, resolved: remote || (known.length === from.length && files.length > 0) };
}

function isFile(file) {
  try { return existsSync(file) && statSync(file).isFile(); } catch { return false; }
}
