// Finds a command that starts a branch build of the provider's app on that app's default profile.
//
// `data.guards.appProfile` describes the app: `app` (its bundle name), `directory` (its folder in a checkout),
// `package`, `identity` (a file there and the text proving the folder is this app), `profile` (the default profile),
// `isolation` (the switch that names another profile), `isolatedMode` (an environment mode with its own profile),
// `launchers` (scripts that start the app) and `run` (the isolated way to start it). A launcher's `when` limits it to
// arguments that start the app, `unless` lists arguments that stop it from doing so, and `passes` is the word after
// which it hands arguments to the app; without `passes` the switch never reaches the app.
//
// A command is followed through package managers, turbo, just and package scripts. Whatever cannot be read, such as an
// unknown directory, another machine or a program that starts the app by itself, is not a finding.

import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandCalls } from "./command-calls.mjs";

const MAX_DEPTH = 6;
const PROGRAMS = /\b(?:electron|open|npm|npx|pnpm|pnpx|yarn|bunx?|turbo|just|node|tsx)\b/;
const SCRIPT_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const DIRECTORY_OPTIONS = new Set(["-C", "--dir", "--prefix", "--cwd"]);
const PACKAGE_OPTIONS = new Set(["-F", "--filter", "--filter-prod", "-w", "--workspace"]);
const VALUED = {
  runner: new Set(["-p", "--package", "-c", "--call", "--config", "--loglevel", "--reporter", "--workspace-concurrency", "--concurrency", "--env-mode", "--log-order", "--output-logs", "--ui"]),
  node: new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--tsconfig"]),
  electron: new Set(["-r", "--require"]),
  just: new Set(["-f", "--justfile", "-d", "--working-directory", "--set", "--shell", "--dotenv-path"]),
};
/** `$PWD` or `$(pwd)` at the start of a word, as commandSegments writes them. */
const WORKING_DIRECTORY = /^(?:\$PWD|\$\{PWD\}|\0e(?:%24\(pwd\)|%60pwd%60)\0)(?=\/|$)/;
/** Options that make electron print something or start with no app. */
const NOT_A_LAUNCH = new Set(["-v", "--version", "-h", "--help", "-a", "--abi", "-i", "--interactive"]);

/** What `command` starts on the default profile of an app in `readRules()`, as `{ rule, fix }`, or null. */
export function defaultProfileLaunch(command, cwd, readRules, { environment = process.env, home = os.homedir() } = {}) {
  if (!PROGRAMS.test(command)) return null;
  for (const rule of readRules()) {
    const fix = inCommand(command, { rule, home, cwd, environment, depth: 0 });
    if (fix) return { rule, fix };
  }
  return null;
}

function inCommand(command, context) {
  if (context.depth > MAX_DEPTH) return null;
  for (const call of commandCalls(command, context.cwd, { trackArguments: true, environment: context.environment })) {
    if (call.remote || !call.words?.length) continue;
    // A value the shell alone knows stays as written, so no later step mistakes it for a literal one.
    const words = call.words.map((word, index) => call.valueAt(index) ?? (call.uncertainCwd ? word : word.replace(WORKING_DIRECTORY, () => call.cwd)));
    const fix = inWords(words, { ...context, cwd: call.uncertainCwd ? null : call.cwd, environment: { ...context.environment, ...call.exported } });
    if (fix) return fix;
  }
  return null;
}

function inWords(input, context) {
  const words = withoutPrefix(input, context);
  const program = path.basename(words[0] ?? "").replace(/@[^@]*$/, "");
  if (program === "electron") return electronLaunch(words.slice(1), context);
  if (program === "open") return openedBundle(words.slice(1), context);
  if (program === "node" || program === "tsx") return nodeScript(words.slice(1), context);
  if (program === "turbo") return turboTask(words.slice(1), context);
  if (program === "just") return justRecipe(words.slice(1), context);
  if (SCRIPT_RUNNERS.has(program)) return packageCommand(program, words.slice(1), context);
  if (PACKAGE_RUNNERS.has(program)) return inWords(words.slice(1 + optionsEnd(words.slice(1), VALUED.runner)), context);
  return null;
}

/** The command after `nice -n 5`, a time limit, `cross-env NAME=value` and the like, with their assignments applied. */
function withoutPrefix(input, context) {
  let words = input;
  for (;;) {
    const program = path.basename(words[0] ?? "");
    const assignment = /^([A-Za-z_]\w*)=(.*)$/s.exec(words[0] ?? "");
    if (assignment) {
      context.environment[assignment[1]] = assignment[2];
      words = words.slice(1);
    } else if (program === "corepack") words = words.slice(1);
    else if (program === "mise" && ["exec", "x"].includes(words[1]) && words.includes("--")) words = words.slice(words.indexOf("--") + 1);
    else if (program === "cross-env" || program === "setsid" || program === "env") words = words.slice(1 + optionsEnd(words.slice(1), new Set(["-u", "--unset"])));
    else if (program === "timeout" || program === "gtimeout") words = words.slice(2 + optionsEnd(words.slice(1), new Set(["-s", "-k", "--signal", "--kill-after"])));
    else if (["nice", "arch", "caffeinate", "stdbuf", "taskpolicy"].includes(program)) {
      words = words.slice(1 + optionsEnd(words.slice(1), new Set(["-n", "-arch", "-e", "-t", "-w", "-i", "-o", "-c"].filter((option) => program !== "caffeinate" || ["-t", "-w"].includes(option)))));
    } else return words;
  }
}

/** The index of the first word that is not an option or an option's value; a `--` is passed over. */
function optionsEnd(words, valued) {
  let index = 0;
  while (words[index]?.startsWith("-") && words[index] !== "--") index += valued.has(words[index]) ? 2 : 1;
  return words[index] === "--" ? index + 1 : index;
}

function electronLaunch(args, context) {
  if (args.some((word) => NOT_A_LAUNCH.has(word)) || on(context.environment.ELECTRON_RUN_AS_NODE)) return null;
  const app = args[optionsEnd(args, VALUED.electron)];
  if (app === undefined || !appDirectory(app, context)) return null;
  return isolated(switches(args), context) ? null
    : `add ${context.rule.isolation}<a new temporary folder> right after the app's path${args.includes("--") ? ", before the `--`" : ""}`;
}

/** The arguments Chromium reads switches from: those before a `--`. */
const switches = (args) => args.includes("--") ? args.slice(0, args.indexOf("--")) : args;

/** `open` starts a bundle it is given, or the one `-a` names; anything else it opens is a document. */
function openedBundle(args, context) {
  const { rule } = context;
  const end = args.indexOf("--args");
  const own = end === -1 ? args : args.slice(0, end);
  const passed = end === -1 ? [] : args.slice(end + 1);
  if (own.some((word) => /^-[a-zA-Z]*[Retfb]$/.test(word) || word === "--reveal")) return null;
  const named = own.findIndex((word) => /^-[a-zA-Z]*a$/.test(word));
  const bundles = named === -1 ? own : [own[named + 1]];
  const settings = own.flatMap((word, index) => word === "--env" ? [own[index + 1] ?? ""] : []).map((entry) => entry.split(/=(.*)/s));
  // open hands the app the login session's environment, not the shell's.
  const opened = { ...context, environment: Object.fromEntries(settings) };
  const launches = bundles.some((word) => {
    const bundle = /\.app\/?$/.test(word ?? "") ? located(word, context) : null;
    if (!bundle) return false;
    if (path.basename(bundle) === "Electron.app") return passed.some((argument) => !argument.startsWith("-") && appDirectory(argument, context));
    return Boolean(appDirectory(path.dirname(bundle), context)) || path.basename(bundle) === `${rule.app}.app` && Boolean(checkoutOf(path.dirname(bundle), rule));
  });
  return launches && !isolated(passed, opened) ? `end the command with --args ${rule.isolation}<a new temporary folder>` : null;
}

function nodeScript(args, context) {
  const { rule } = context;
  const start = optionsEnd(args, VALUED.node);
  const run = args.slice(0, start).findIndex((word) => word === "--run" || word.startsWith("--run="));
  if (run !== -1) {
    const [name, ...rest] = args[run] === "--run" ? args.slice(run + 1) : [args[run].slice("--run=".length), ...args.slice(run + 1)];
    const found = context.cwd && packageScripts(context.cwd);
    return typeof found?.scripts[name] === "string" ? scriptLaunch(found, name, rest[0] === "--" ? rest.slice(1) : rest, context) : null;
  }
  if (args.slice(0, start).some((word) => ["-e", "--eval", "-p", "--print", "-c", "--check", "--test"].includes(word))) return null;
  const script = located(args[start], context);
  if (!script) return null;
  const rest = args.slice(start + 1);
  if (/\/electron\/cli\.js$|\/\.bin\/electron$/.test(script)) return electronLaunch(rest, context);
  const checkout = checkoutOf(path.dirname(script), rule);
  const launcher = checkout && rule.launchers?.find((entry) => path.join(checkout, entry.script) === script);
  if (!launcher || launcher.when && !new RegExp(launcher.when).test(rest.join(" ")) || rest.some((word) => launcher.unless?.includes(word))) return null;
  const at = launcher.passes === undefined ? -1 : rest.indexOf(launcher.passes);
  if (isolated(at === -1 ? [] : switches(rest.slice(at + 1)), context)) return null;
  return launcher.passes === undefined ? "leave out the option that starts it this way"
    : `end the command with ${launcher.passes} ${rule.isolation}<a new temporary folder>`;
}

/** `pnpm start`, `npm run dev -- ...`, `yarn workspace <name> start`, `pnpm --filter <name> exec electron .`. */
function packageCommand(program, input, context) {
  let words = program === "npm" ? optionsFirst(input) : input;
  let { cwd } = context;
  const packages = [];
  let everywhere = false;
  const options = () => {
    while (words[0]?.startsWith("-") && words[0] !== "--") {
      const [name, attached] = words[0].split(/=(.*)/s);
      const takesName = PACKAGE_OPTIONS.has(name) && !(program === "pnpm" && name === "-w");
      const valued = attached === undefined && (DIRECTORY_OPTIONS.has(name) || takesName || VALUED.runner.has(name));
      const value = attached ?? (valued ? words[1] : undefined);
      if (DIRECTORY_OPTIONS.has(name)) cwd = located(value, { ...context, cwd });
      else if (takesName) packages.push(value ?? "");
      else if (["-r", "--recursive", "--workspaces", "-ws"].includes(name)) everywhere = true;
      else if (program === "pnpm" && ["-w", "--workspace-root"].includes(name)) cwd = checkoutOf(cwd, context.rule);
      words = words.slice(valued ? 2 : 1);
    }
  };
  options();
  if (program === "yarn" && words[0] === "workspace") {
    packages.push(words[1] ?? "");
    words = words.slice(2);
  }
  const action = words[0];
  const executes = ["exec", "x", "dlx"].includes(action);
  if (executes || ["run", "run-script"].includes(action)) {
    words = words.slice(1);
    options();
  }
  if (packages.length || everywhere) cwd = chosenPackage(packages, cwd, context.rule);
  if (!cwd || !words.length) return null;
  const inside = { ...context, cwd };
  if (executes) return inWords(words[0] === "--" ? words.slice(1) : words, inside);
  const [name, ...rest] = words;
  const found = packageScripts(cwd);
  if (typeof found?.scripts[name] !== "string") {
    // Without a script of that name, pnpm, yarn and bun run the installed program.
    return program === "bun" && /\.[cm]?[jt]s$/.test(name) ? nodeScript(words, inside) : program === "npm" ? null : inWords(words, inside);
  }
  // npm keeps every option before `--` for itself and drops the `--`; yarn drops it too; pnpm and bun pass it on.
  const at = rest.indexOf("--");
  const kept = at === -1 ? rest : rest.slice(0, at);
  const passed = program === "npm" ? [...kept.filter((word) => !word.startsWith("-")), ...(at === -1 ? [] : rest.slice(at + 1))]
    : program === "yarn" && at !== -1 ? [...kept, ...rest.slice(at + 1)] : rest;
  const fix = scriptLaunch(found, name, passed, inside);
  return fix && program === "npm" && !fix.startsWith("leave") ? `${fix}; npm passes on only what follows a \`--\` of its own` : fix;
}

/** npm reads its own options wherever they stand before `--`. */
function optionsFirst(words) {
  const end = words.includes("--") ? words.indexOf("--") : words.length;
  const options = [];
  const rest = [];
  for (let index = 0; index < end; index += 1) {
    if (!words[index].startsWith("-")) rest.push(words[index]);
    else {
      options.push(words[index]);
      if ([DIRECTORY_OPTIONS, PACKAGE_OPTIONS, VALUED.runner].some((valued) => valued.has(words[index])) && index + 1 < end) options.push(words[index += 1]);
    }
  }
  return [...options, ...rest, ...words.slice(end)];
}

function scriptLaunch({ directory, scripts }, name, args, context) {
  const body = [scripts[name], ...args.map(quoted)].join(" ");
  return inCommand(body, { ...context, cwd: directory, depth: context.depth + 1 });
}

/** `turbo run dev`: the task in the app's own package, unless a filter or the current folder leaves that package out. */
function turboTask(args, context) {
  const { rule } = context;
  const end = args.indexOf("--");
  const own = end === -1 ? args : args.slice(0, end);
  const tasks = [];
  const packages = [];
  let { cwd } = context;
  for (let index = 0; index < own.length; index += 1) {
    const [name, attached] = own[index].split(/=(.*)/s);
    const value = () => attached ?? own[index += 1];
    if (name === "--dry" || name === "--dry-run" || name === "--graph") return null;
    if (name === "-F" || name === "--filter") packages.push(value() ?? "");
    else if (name === "--cwd") cwd = located(value(), context);
    else if (VALUED.runner.has(name)) value();
    else if (!name.startsWith("-") && name !== "run") tasks.push(name);
  }
  if (!cwd) return null;
  const nearest = packageScripts(cwd);
  const root = checkoutOf(cwd, rule);
  const directory = packages.length || nearest?.directory === root ? chosenPackage(packages, cwd, rule) : nearest?.directory;
  if (!directory) return null;
  const found = packageScripts(directory);
  // turbo hands a task only the variables its configuration names, unless told to pass them all.
  const environment = { ...context.environment };
  const mode = rule.isolatedMode?.name;
  if (mode && !own.join(" ").includes("--env-mode=loose") && !own.join(" ").includes("--env-mode loose") && !nearestFile(directory, ["turbo.json"])?.text.includes(mode)) delete environment[mode];
  for (const task of tasks) {
    const name = task.startsWith(`${rule.package}#`) ? task.slice(rule.package.length + 1) : task;
    const fix = typeof found?.scripts[name] === "string" ? scriptLaunch(found, name, end === -1 ? [] : args.slice(end + 1), { ...context, environment, cwd: directory }) : null;
    if (fix) return packages.length ? fromScript(fix) : `leave the app out with --filter='!${rule.package}'`;
  }
  return null;
}

/** The app's folder when the package filters (none means every package) name it, else null. */
function chosenPackage(filters, cwd, rule) {
  const root = checkoutOf(cwd, rule);
  if (!root) return null;
  const plain = (filter) => filter.replace(/^\^?\.\.\.\^?|\^?\.\.\.$/g, "").replace(/^\{(.*)\}$/, "$1").replace(/^\.\//, "").replace(/\/$/, "");
  const names = (filter) => {
    const glob = plain(filter).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, (stars) => stars.length > 1 ? ".*" : "[^/]*");
    return [rule.package, rule.directory].some((name) => new RegExp(`^${glob}$`).test(name));
  };
  if (filters.some((filter) => filter.startsWith("!") && names(filter.slice(1)))) return null;
  const chosen = filters.filter((filter) => !filter.startsWith("!"));
  return chosen.length === 0 || chosen.some(names) ? path.join(root, rule.directory) : null;
}

/** `just <recipe>...`: each named recipe up to one that takes parameters, whose later words are its arguments. */
function justRecipe(args, context) {
  if (args.some((word) => ["-n", "--dry-run", "-l", "--list", "-s", "--show", "--usage"].includes(word))) return null;
  const file = context.cwd && nearestFile(context.cwd, ["justfile", "Justfile", ".justfile"]);
  if (!file) return null;
  for (const name of args.slice(optionsEnd(args, VALUED.just)).filter((word) => !/^[\w-]+=/.test(word))) {
    const recipe = recipeNamed(name, file);
    if (!recipe) return null;
    const fix = recipeLaunch(recipe, file, context);
    if (fix || recipe.parameters) return fix;
  }
  return null;
}

/** A recipe or the one an alias names: its line, parameters and the recipes it depends on. */
function recipeNamed(name, { text }) {
  const lines = text.split("\n");
  const target = lines.map((line) => /^alias\s+([\w-]+)\s*:=\s*([\w-]+)/.exec(line)).find((alias) => alias?.[1] === name)?.[2] ?? name;
  for (const [start, line] of lines.entries()) {
    const header = /^@?([\w-]+)((?:\s[^:]*)?):(?!=)(.*)$/.exec(line);
    if (header?.[1] === target) return { lines, start, parameters: header[2].trim() !== "", needs: header[3].replace(/#.*$/, "").match(/[\w-]+/g) ?? [] };
  }
  return null;
}

/** What a recipe's dependencies or its own lines start, each line run from the justfile's folder. */
function recipeLaunch({ lines, start, needs }, file, context) {
  if (context.depth > MAX_DEPTH) return null;
  for (const need of needs) {
    const recipe = recipeNamed(need, file);
    const fix = recipe && recipeLaunch(recipe, file, { ...context, depth: context.depth + 1 });
    if (fix) return fix;
  }
  const length = lines.slice(start + 1).findIndex((line) => /^\S/.test(line));
  const body = lines.slice(start + 1, length === -1 ? undefined : start + 1 + length).map((line) => line.trim().replace(/^[@-]+/, ""))
    .join("\n").replaceAll("{{justfile_directory()}}", file.directory);
  const inside = { ...context, cwd: file.directory, depth: context.depth + 1 };
  if (body.startsWith("#!")) {
    const fix = inCommand(body, inside);
    return fix && fromScript(fix);
  }
  for (const line of body.replace(/\\\n/g, " ").split("\n")) {
    const fix = inCommand(line, inside);
    if (fix) return fromScript(fix);
  }
  return null;
}

/** A runner that keeps extra arguments for itself: the fix belongs on the command it runs. */
const fromScript = (fix) => `run its command yourself and ${fix}`;

/** Whether these arguments or the environment give the app a profile of its own; one that cannot be read counts. */
function isolated(args, { rule, environment, cwd, home }) {
  const mode = rule.isolatedMode && environment[rule.isolatedMode.name];
  if (typeof mode === "symbol" || typeof mode === "string" && rule.isolatedMode.values.includes(mode.trim().toLowerCase())) return true;
  const values = args.filter((word) => word.startsWith(rule.isolation)).map((word) => word.slice(rule.isolation.length));
  const value = values.at(-1);
  if (value === undefined || value === "") return false;
  if (/[$`\0]/.test(value)) return true;
  const absolute = path.resolve(cwd ?? "/", value.replace(/^~(?=\/)/, home));
  return absolute.toLowerCase() !== path.resolve(rule.profile.replace(/^~(?=\/)/, home)).toLowerCase();
}

const on = (value) => typeof value === "symbol" || typeof value === "string" && value !== "";
const quoted = (word) => /^[\w@%+=:,./-]+$/.test(word) ? word : /[$`]/.test(word) ? `"${word.replace(/["\\]/g, "\\$&")}"` : `'${word.replaceAll("'", "'\\''")}'`;

/** The absolute path of `word` with links resolved, or null when its folder is not known. */
function located(word, { cwd, home }) {
  if (typeof word !== "string" || /[$`\0]/.test(word)) return null;
  const expanded = word.replace(/^~(?=\/|$)/, home);
  if (!path.isAbsolute(expanded) && !cwd) return null;
  const absolute = path.resolve(cwd ?? "/", expanded);
  try { return realpathSync(absolute); } catch { return absolute; }
}

/** The app's folder that `word` is or lies in, or null. */
function appDirectory(word, context) {
  const start = located(word, context);
  const checkout = start && checkoutOf(start, context.rule);
  const directory = checkout && path.join(checkout, context.rule.directory);
  return directory && (start === directory || start.startsWith(directory + path.sep)) ? directory : null;
}

/** The nearest folder at or above `start` that holds this app's source, or null. */
function checkoutOf(start, rule) {
  for (let directory = start; directory; directory = path.dirname(directory)) {
    try {
      if (readFileSync(path.join(directory, rule.directory, rule.identity.file), "utf8").includes(rule.identity.text)) return directory;
    } catch { /* Not a checkout of this app. */ }
    if (path.dirname(directory) === directory) return null;
  }
  return null;
}

function nearestFile(start, names) {
  for (let directory = start; ; directory = path.dirname(directory)) {
    for (const name of names) {
      try { return { directory, text: readFileSync(path.join(directory, name), "utf8") }; } catch { /* Not here. */ }
    }
    if (path.dirname(directory) === directory) return null;
  }
}

function packageScripts(cwd) {
  const file = nearestFile(cwd, ["package.json"]);
  try { return file && { directory: file.directory, scripts: JSON.parse(file.text).scripts ?? {} }; } catch { return null; }
}
