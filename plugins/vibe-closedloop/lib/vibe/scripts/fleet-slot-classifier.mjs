import { readFileSync } from "node:fs";
import { join } from "node:path";

const PATH = /^(?:\.[/])?[\w@.+/-]+$/;
const LINT_FILE = /\.[a-z][\w]*$/i;
const TEST_FILE = /(?:^|\/)[\w@+-][\w@.+-]*\.(?:test|spec)\.[cm]?[jt]sx?$/;
const STACK_PATH = /(?:^|[/.:_-])(?:e2e|playwright|browser|electron|smoke|perf|benchmark)(?:[/.:_-]|$)/i;
const PACKAGE = /^(?:@[\w.-]+\/)?[\w.-]+$/;

function files(args, pattern = PATH) {
  return args.length > 0 && args.every(arg => !arg.startsWith("-") && PATH.test(arg)
    && arg !== "." && !arg.startsWith("/") && !arg.endsWith("/") && !arg.includes("..") && pattern.test(arg) && !STACK_PATH.test(arg));
}

/** Read the root manifest to distinguish a package filter from workspace-wide work. */
function rootPackageName(worktree) {
  if (!worktree) return undefined;
  try {
    const { name } = JSON.parse(readFileSync(join(worktree, "package.json"), "utf8"));
    return typeof name === "string" && PACKAGE.test(name) ? name : undefined;
  } catch { return undefined; }
}

/** Classify only direct commands with an explicit, bounded selection. Unknown wrappers stay heavy. */
function targeted(command, worktree) {
  if (typeof command === "string" && !/^(?:(?:[\w@.+/:-]+|'[\w@.+/:-]+') +)*(?:[\w@.+/:-]+|'[\w@.+/:-]+')$/.test(command.trim())) return false;
  const [bin, ...args] = typeof command === "string" ? command.trim().split(/ +/).map(word => word.replace(/^'|'$/g, "")) : command;
  if (bin === "node" && args[0] === "--test") return files(args.slice(1), TEST_FILE);
  if (bin !== "pnpm" && bin !== "npm" && bin !== "vitest" && bin !== "biome") return false;
  const packageManager = bin === "pnpm" || bin === "npm";
  const scope = args[1] ?? "";
  const filtered = bin === "pnpm" && ["--filter", "-F"].includes(args[0]);
  const rootName = filtered ? rootPackageName(worktree) : undefined;
  const scoped = filtered && rootName && PACKAGE.test(scope) && scope !== "." && !STACK_PATH.test(scope)
      && scope !== rootName && scope !== rootName.split("/").at(-1)
    || (bin === "pnpm" && ["--dir", "-C"].includes(args[0]) || bin === "npm" && args[0] === "--prefix")
      && files(args.slice(1, 2)) && !scope.replace(/^\.\//, "").split("/").includes(".");
  const [tool, action, ...rest] = packageManager
    ? args.slice((scoped ? 2 : 0) + (args[scoped ? 2 : 0] === "exec" ? 1 : 0))
    : [bin, ...args];
  if (scoped && (tool === "typecheck" && action === undefined || tool === "run" && action === "typecheck" && !rest.length)) return true;
  if (tool === "biome" && (action === "check" || action === "lint")) return files(rest, LINT_FILE);
  if (tool !== "vitest" || action !== "run") return false;
  if (rest[0] === "--config") return files(rest.slice(1, 2)) && files(rest.slice(2), TEST_FILE);
  return files(rest, TEST_FILE);
}

/** One policy for plain and native handoff lanes, exact-tree recipes and pristine capture. */
export function fleetSlotFor({ commands = [], nativeLegs, pristineInputs = false, requiresHeavy = false, worktree }) {
  if (requiresHeavy) return "heavy";
  if (pristineInputs) return "medium";
  if (nativeLegs) return nativeLegs.length && nativeLegs.every(leg =>
    leg.surface === "package" && leg.packages.length === 1 && /^test(?::[\w-]+)?$/.test(leg.script)
    && !STACK_PATH.test(leg.script) && leg.selection.mode === "targeted"
    && files(leg.selection.specs, TEST_FILE)) ? "medium" : "heavy";
  return commands.length && commands.every(command => targeted(command, worktree)) ? "medium" : "heavy";
}
