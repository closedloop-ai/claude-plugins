import { randomUUID } from "node:crypto";
import { TOOL_REPO } from "./cloud-mutation-install.mjs";
import { githubRepository } from "./github-remote.mjs";

/**
 * The one command a Claude cloud session runs as its own signed-in user: vibe's Claude eval of a commit on main. Every
 * other lane runs as the locked-down lane user, who has no sign-in. Code on main is reviewed, and code of any other
 * commit could read the session's sign-in, so a condition that is not met refuses the eval and never changes its user.
 */
export const SESSION_EVAL_REFUSED = "CLOUD_SESSION_EVAL_REFUSED";
const EVAL_COMMAND = ["node", "--experimental-strip-types", "tools/vibe-bench/src/cli.ts", "eval-cloud-half"];
const EVAL_REPOSITORY = githubRepository(TOOL_REPO).toLowerCase();
/** A user's own model credentials. A session that carries one could run the eval on it, so the eval refuses. */
export const USER_MODEL_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
/**
 * All the eval gets from the session: its programs, the home that holds the sign-in, and its certificates. The marker
 * lets the eval's own key guard recognize the session, and that guard keeps it from the Claude it starts: with the
 * marker Claude Code runs without its command sandbox.
 */
const EVAL_ENVIRONMENT = ["HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "CLAUDE_CONFIG_DIR",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "CLAUDE_CODE_REMOTE"];

/** The pinned eval command of one runtime. Its case names are checked, so it holds no quote, option or shell character. */
export function evalHalfCommand(runtime, commit, artifact, cases) {
  if (!["claude", "codex"].includes(runtime) || !/^[a-f0-9]{40}$/.test(commit) || !/^vibe-nightly-half-[a-z0-9-]+\.json$/.test(artifact) ||
      !cases.length || new Set(cases).size !== cases.length ||
      (cases.join(" ") !== "--all" && cases.some(id => !/^[a-z0-9][a-z0-9-]+$/.test(id)))) {
    throw new Error("eval-cloud-half-input-invalid");
  }
  const command = [...EVAL_COMMAND, runtime, commit, artifact, ...cases].join(" ");
  if (command.length > 1000) throw new Error("eval-cloud-half-arguments-too-long");
  return command;
}

const plainWords = command => String(command).replace(/['"]/g, "").trim().split(/\s+/);

/** Whether a command tries to be the Claude eval, however it is written. Only its exact form is accepted later. */
export function isClaudeEvalCommand(command) {
  const words = plainWords(command), at = words.indexOf("eval-cloud-half");
  return at >= 0 && words[at + 1] !== "codex" && words.includes("claude");
}

/** The commit an exact eval command names, or null for any other text. */
function evalCommit(command) {
  const [runtime, commit, artifact, ...cases] = plainWords(command).slice(EVAL_COMMAND.length);
  try { return runtime === "claude" && evalHalfCommand(runtime, commit, artifact, cases) === command ? commit : null; }
  catch { return null; }
}

const refusal = (reason, fix) => `${SESSION_EVAL_REFUSED}: ${reason}. ${fix}.`;
const BUILD_REQUEST = "Build the request with eval-cloud-claude-request and send it unchanged";

/** What the launching machine and the cloud host both check: the exact command, its commit, and nothing beside it. */
function shapeProblem({ claude, commit, lanes, lane, settings }) {
  if (!claude) return refusal("this is not a Claude cloud session", "Run the Claude eval through Claude cloud validation");
  const named = evalCommit(lane.command);
  if (!named) return refusal("this is not the exact Claude eval command", BUILD_REQUEST);
  if (named !== commit) return refusal("the command names another commit than the one checked out", BUILD_REQUEST);
  if (lanes.length !== 1) return refusal("the Claude eval must be the request's only lane", "Send the other lanes in their own request");
  if (settings.length) return refusal(`the eval lane sets ${settings.join(", ").slice(0, 80)}`, BUILD_REQUEST);
  return null;
}

const otherRepository = () => refusal("the checkout belongs to another repository", `Run the Claude eval in ${EVAL_REPOSITORY}`);

/** The refusal of a request with a Claude eval, before it is sent. The cloud host decides again for itself. */
export function sessionEvalRequestProblem(request, lanes) {
  const lane = lanes.find(({ command }) => isClaudeEvalCommand(command));
  if (!lane) return null;
  const asked = request.lanes.find(({ name }) => name === lane.name) ?? lane;
  return shapeProblem({ claude: request.provider === "claude", commit: request.commit, lanes, lane,
    settings: Object.keys(asked).filter(key => !["name", "command", "expectedMinutes", "intent"].includes(key)) }) ??
    (request.repository?.toLowerCase() === EVAL_REPOSITORY ? null : otherRepository());
}

/**
 * The cloud host's refusal of the Claude eval, or null when it may run as the session's user. It fetches main itself,
 * right before the start: neither the request nor an older ref in the checkout can vouch for the commit.
 */
export function sessionEvalProblem({ lane, session, target, environment, run }) {
  const plan = session?.plan;
  const shape = shapeProblem({ claude: Boolean(plan) && plan.provider !== "codex" && environment.CLAUDE_CODE_REMOTE === "true",
    commit: plan?.commit, lanes: plan?.lanes, lane, settings: Object.keys(lane).filter(key => (lane[key] ?? false) !== false && !["name", "command"].includes(key)) });
  if (shape) return shape;
  const git = (cwd, ...args) => run("git", args, { cwd, env: environment, timeout: 300_000 });
  const read = (cwd, ...args) => { const { exitCode, stdoutTail } = git(cwd, ...args); return exitCode === 0 ? stdoutTail.trim() : null; };
  if (githubRepository(read(session.checkout, "remote", "get-url", "origin"))?.toLowerCase() !== EVAL_REPOSITORY) return otherRepository();
  const key = USER_MODEL_KEYS.find(name => environment[name]?.trim());
  if (key) return refusal(`the cloud environment sets ${key}`, "Remove that key from the environment and start a new run");
  if (read(target, "rev-parse", "HEAD") !== plan.commit) return refusal("the eval's checkout is at another commit", "Start a new run");
  if (read(target, "status", "--porcelain", "--ignored") !== "") return refusal("the eval's checkout has changed files", "Start a new run");
  const main = `refs/vibe/session-eval/${randomUUID()}`;
  const shallow = read(session.checkout, "rev-parse", "--is-shallow-repository") === "true";
  const fetched = git(session.checkout, "fetch", "--quiet", "--no-tags", ...(shallow ? ["--unshallow"] : []), "origin", `+refs/heads/main:${main}`);
  if (fetched.exitCode !== 0) return refusal(`main could not be fetched to check the commit (git exit ${fetched.exitCode})`, "Start a new run");
  const onMain = git(session.checkout, "merge-base", "--is-ancestor", plan.commit, main).exitCode === 0;
  git(session.checkout, "update-ref", "-d", main);
  return onMain ? null : refusal(`commit ${plan.commit.slice(0, 12)} is not on main`, "Merge it first, then run the eval of a commit on main");
}

/** The session's own environment, cut to the names the eval needs. */
export function sessionEvalEnvironment(environment, PATH) {
  return { PATH, ...Object.fromEntries(EVAL_ENVIRONMENT.flatMap(name => environment[name] === undefined ? [] : [[name, environment[name]]])) };
}
