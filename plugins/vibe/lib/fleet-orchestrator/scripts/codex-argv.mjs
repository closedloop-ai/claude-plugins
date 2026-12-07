import path from "node:path";
import { fileURLToPath } from "node:url";

const CODEX_GLOBAL_VALUES = new Set(["-c", "--config", "-m", "--model", "-p", "--profile", "-s", "--sandbox",
  "-a", "--ask-for-approval", "-C", "--cd", "--add-dir", "--enable", "--disable", "--local-provider", "-i", "--image",
  "--remote", "--remote-auth-token-env"]);
const CODEX_PROMPT_VALUES = new Set([...CODEX_GLOBAL_VALUES, "--base", "--commit", "--title", "--thread-source",
  "--cyber-access-program", "--output-schema", "--color", "-o", "--output-last-message"]);
const CODEX_PROMPT_SWITCHES = new Set(["--uncommitted", "--strict-config", "--oss", "--approve-for-me", "--worktree",
  "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--trust",
  "--full-auto", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--json"]);

/** The executable subcommand, after global options; quoted prompts and ordinary state commands are data. */
export function codexLaunchAt(words) {
  if (path.basename(words?.[0] ?? "") !== "codex") return -1;
  let i = 1;
  while (words[i]?.startsWith("-")) {
    if (words[i] === "--") { i++; break; }
    i += CODEX_GLOBAL_VALUES.has(words[i]) ? 2 : 1;
  }
  return ["exec", "e", "review"].includes(words[i]) ? i : -1;
}

/** Read the positional Codex brief. An option value, absent prompt, or unknown argument form grants no role. */
export function codexBrief(args) {
  let prompt = null;
  let options = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === null) return "";
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-") && arg !== "-") {
      const option = arg.split("=", 1)[0];
      if (CODEX_PROMPT_VALUES.has(option)) {
        if (arg === option && typeof args[++index] !== "string") return "";
      } else if (!CODEX_PROMPT_SWITCHES.has(arg)) return "";
    } else {
      if (prompt !== null) return "";
      prompt = arg;
    }
  }
  return prompt ?? "";
}

/** Close stdin only for exec with a recognized positional prompt. */
export function codexHasPositionalPrompt(args) {
  const launch = codexLaunchAt(args);
  if (!["exec", "e"].includes(args[launch])) return false;
  const brief = codexBrief(args.slice(launch + 1));
  return brief !== "" && brief !== "-";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = codexHasPositionalPrompt(process.argv.slice(2)) ? 0 : 1;
}
