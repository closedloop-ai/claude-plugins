import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const THREAD = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** A help-only preflight shared by setup and dispatch. It cannot start a cloud turn. */
export function codexCloudSurface(run, cwd) {
  const help = run("codex", ["exec", "--help"], { cwd });
  if (help.status === 0 && /^\s+--cloud(?:\s|$)/m.test(help.stdout ?? "")) return { ok: true };
  const version = run("codex", ["--version"], { cwd });
  const reported = version.status === 0 ? version.stdout?.trim() ?? "" : "";
  const app = /^codex(?:-cli)?\s+[\w.+-]+/i.exec(reported)?.[0] ?? "installed Codex CLI (version unavailable)";
  return { ok: false, detail: `${app} does not expose codex exec --cloud` };
}

/** The synchronous cloud turn is live only after its actual thread event, and complete only after exit and turn completion. */
export function codexCloudEvents(onThread = () => {}) {
  let taskId, completed = false, failure, finalMessage;
  return {
    read(line) {
      let parsed;
      try { parsed = JSON.parse(line); } catch { return; }
      if (parsed.type === "thread.started" && THREAD.test(parsed.thread_id) && !taskId) {
        taskId = parsed.thread_id;
        onThread(taskId);
      } else if (taskId && parsed.type === "turn.completed") {
        completed = true;
      } else if (parsed.type === "turn.failed") {
        failure = parsed.error?.message;
      } else if (taskId && parsed.type === "item.completed" && parsed.item?.type === "agent_message" &&
        (parsed.item.phase === undefined || parsed.item.phase === "final_answer")) {
        finalMessage = parsed.item.text;
      }
    },
    result(status) { return { taskId, completed: status === 0 && completed && !failure, failure, finalMessage }; },
  };
}

/** Consume the stream incrementally and keep bounded diagnostics without a tool-content buffer. */
export async function runCodexCloud(args, { cwd, timeout, onLine }) {
  const child = spawn("codex", args, { cwd, timeout, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", data => { stderr = (stderr + data).slice(-4096); });
  const exited = new Promise(resolve => {
    child.on("error", error => resolve({ status: null, error }));
    child.on("close", (status, signal) => resolve({ status, signal }));
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) onLine(line);
    return { ...await exited, stderr };
  } catch (error) {
    child.kill();
    await exited;
    throw error;
  } finally { lines.close(); }
}
