import path from "node:path";
import { fileURLToPath } from "node:url";

const CODEX_GLOBAL_VALUES = new Set(["-c", "--config", "-m", "--model", "-p", "--profile", "-s", "--sandbox",
  "-a", "--ask-for-approval", "-C", "--cd", "--add-dir", "--enable", "--disable", "--local-provider", "-i", "--image",
  "--remote", "--remote-auth-token-env"]);
const CODEX_PROMPT_VALUES = new Set([...CODEX_GLOBAL_VALUES, "--base", "--commit", "--title", "--thread-source",
  "--cyber-access-program", "--output-schema", "--color", "-o", "--output-last-message"]);
const CODEX_PROMPT_SWITCHES = new Set(["--uncommitted", "--strict-config", "--oss", "--approve-for-me", "--worktree",
  "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--trust",
  "--full-auto", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--json", "--experimental-json"]);

/** A separated variadic image option ends at the next flag or operand delimiter. */
function afterImageValues(args, index) {
  while (typeof args[index] === "string" && !/^-(?!$)/.test(args[index])) index++;
  return index;
}

function imageOption(option) {
  return option === "-i" || option === "--image";
}

/** The executable subcommand, after global options; quoted prompts and ordinary state commands are data. */
export function codexLaunchAt(words) {
  if (path.basename(words?.[0] ?? "") !== "codex") return -1;
  let i = 1;
  while (words[i]?.startsWith("-")) {
    if (words[i] === "--") { i++; break; }
    if (imageOption(words[i])) i = afterImageValues(words, i + 1);
    else i += CODEX_GLOBAL_VALUES.has(words[i]) ? 2 : 1;
  }
  return ["exec", "e", "review"].includes(words[i]) ? i : -1;
}

/** Read the positional Codex brief. An option value, absent prompt, or unknown argument form grants no role. */
export function codexBrief(args, launchCommand) {
  const nested = ["exec", "e"].includes(launchCommand);
  const positional = [];
  let command;
  let last = false;
  let options = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === null) return "";
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-") && arg !== "-") {
      if (command === "resume" && (arg === "--last" || arg === "--all")) {
        last ||= arg === "--last";
        continue;
      }
      const option = arg.startsWith("--") ? arg.split("=", 1)[0] : arg.slice(0, 2);
      if (CODEX_PROMPT_VALUES.has(option)) {
        if (arg === option && typeof args[++index] !== "string") return "";
        // Separate root image values are variadic. An attached value and resume or fork each consume one value.
        if (arg === option && nested && !command && imageOption(option)) {
          index = afterImageValues(args, index + 1) - 1;
        }
      } else if (!CODEX_PROMPT_SWITCHES.has(arg)) return "";
    } else if (options && nested && !command && positional.length === 0 && ["resume", "fork", "review"].includes(arg)) {
      command = arg;
    } else {
      positional.push(arg);
    }
  }
  // A named session is a selector, not a brief. With --last, the CLI interprets a sole positional as the prompt.
  if (command === "fork" || (command === "resume" && (!last || positional.length === 2))) {
    return positional.length === 2 && positional[0] !== "-" ? positional[1] : "";
  }
  return positional.length === 1 ? positional[0] : "";
}

/** Close stdin only for exec with a recognized positional prompt. */
export function codexHasPositionalPrompt(args) {
  const launch = codexLaunchAt(args);
  if (!["exec", "e"].includes(args[launch])) return false;
  const brief = codexBrief(args.slice(launch + 1), args[launch]);
  return brief !== "" && brief !== "-";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = codexHasPositionalPrompt(process.argv.slice(2)) ? 0 : 1;
}
