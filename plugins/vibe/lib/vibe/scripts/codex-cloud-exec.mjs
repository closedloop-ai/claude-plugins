import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { devNull } from "node:os";
import { createInterface } from "node:readline";
import { cloudHostSetupFailure } from "./cloud-validation-log.mjs";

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

/** Resume only when the installed CLI can request Cloud and the required sandbox on that turn. */
export function codexCloudCanResume(run, cwd, { requireSandbox = false } = {}) {
  const help = run("codex", ["exec", "resume", "--help"], { cwd });
  const output = help.stdout ?? "";
  return help.status === 0 && /^\s+--cloud(?:\s|$)/m.test(output) &&
    (!requireSandbox || /^\s+(?:-s,\s+)?--sandbox(?:\s|$)/m.test(output));
}

/** A thread can be allocated before its first turn is submitted. Publish only an observed turn. */
export function codexCloudEvents(onThread = () => {}) {
  let threadId, started = false, completed = false, failed = false, failure, finalMessage, setupFailure;
  let observedSandbox;
  let commandExecutionObserved = false;
  return {
    read(line) {
      let parsed;
      try { parsed = JSON.parse(line); } catch { return; }
      if (["thread.started", "turn.started", "turn.completed", "turn.failed"].includes(parsed.type)) {
        const mode = parsed.sandbox_mode ?? parsed.sandboxMode ?? parsed.sandbox_policy?.type ?? parsed.sandboxPolicy?.type;
        if (typeof mode === "string" && /^(read-?only|workspace-?write|danger-?full-?access|external-?sandbox)$/i.test(mode)) {
          observedSandbox = mode;
        }
      }
      if (parsed.type === "thread.started" && THREAD.test(parsed.thread_id) && !threadId) {
        threadId = parsed.thread_id;
      } else if (threadId && (parsed.type === "turn.started" || parsed.type === "turn.completed")) {
        if (!started) {
          started = true;
          onThread(threadId);
        }
        if (parsed.type === "turn.completed") completed = true;
      } else if (parsed.type === "turn.failed") {
        failed = true;
        failure = parsed.error?.message;
      } else if (parsed.item?.type === "command_execution") {
        commandExecutionObserved = true;
        if (threadId && parsed.type === "item.completed" && parsed.item.exit_code !== 0) {
          setupFailure ??= cloudHostSetupFailure(parsed.item.aggregated_output) ?? undefined;
        }
      } else if (threadId && parsed.type === "item.completed" && parsed.item?.type === "agent_message" &&
        (parsed.item.phase === undefined || parsed.item.phase === "final_answer")) {
        finalMessage = parsed.item.text;
      }
    },
    result(status) { return { taskId: started ? threadId : undefined, completed: status === 0 && completed && !failure,
      settled: completed || failed, failure, finalMessage, commandExecutionObserved,
      ...(observedSandbox ? { observedSandbox } : {}), ...(setupFailure ? { setupFailure } : {}) }; },
  };
}

/** Consume the stream incrementally and keep bounded diagnostics without a tool-content buffer. */
export async function runCodexCloud(args, { cwd, timeout, onLine }) {
  // The CLI reads to EOF even with a positional prompt. Supply the read end of the null device directly.
  const input = openSync(devNull, "r");
  let child;
  try {
    child = spawn("codex", args, { cwd, stdio: [input, "pipe", "pipe"] });
  } finally {
    closeSync(input);
  }
  // Track our own deadline so an earlier stderr notice cannot hide a timeout.
  let timedOut = false;
  const deadline = timeout > 0 ? setTimeout(() => {
    timedOut = child.kill("SIGKILL");
  }, timeout).unref() : null;
  child.once("exit", () => clearTimeout(deadline));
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
    return { ...await exited, stderr, timedOut };
  } catch (error) {
    child.kill();
    await exited;
    throw error;
  } finally {
    clearTimeout(deadline);
    lines.close();
  }
}
