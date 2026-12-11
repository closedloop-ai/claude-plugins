import { parseArgs } from "node:util";
import { acceptManagedReviewer, followUpManagedReviewer, launchQaGuide, runManagedReviewer } from "../../../plugins/vibe/lib/handoff/scripts/codex-review-runtime.mjs";
import { isModelName } from "../../../plugins/vibe/skills/vibe/scripts/agent-models.mjs";
import { requireLaunchRulings } from "../../../plugins/vibe/lib/fleet-orchestrator/scripts/rulings-lookup.mjs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { runFromCanonicalEntry } from "./cli.js";
import { detachedReviewStatus, launchDetachedReview, runDetachedReview } from "../../../plugins/vibe/lib/handoff/scripts/codex-review-liveness.mjs";

const usage = [
  "codex-reviewer.mjs run --orch-dir DIR --helper NAME --worktree DIR --role ROLE --model MODEL [--effort minimal|low|medium|high|xhigh (default high)] --capabilities FILE --brief FILE [--agent-definition FILE (visual-qa-critic)] [--target TICKET-OR-WRITER] [--detach]",
  "codex-reviewer.mjs status --orch-dir DIR --review-dir DIR",
  "codex-reviewer.mjs accept --orch-dir DIR --helper NAME --report FILE",
  "codex-reviewer.mjs follow-up --orch-dir DIR --session-id ID --brief FILE",
  "codex-reviewer.mjs qa-guide --orch-dir DIR --helper NAME --worktree DIR --writer-thread ID --model MODEL --brief FILE",
  "Accept only after independently checking the final report.",
  "run consults current rulings before starting the review.",
].join("\n");
const stringOption = { type: "string" } as const;

function authorizeReview(input: { orchDir: string; worktree: string; helper: string; target?: string }) {
  requireLaunchRulings({ orchDir: input.orchDir, action: "review", launch: "review", cwd: input.worktree,
    names: [input.helper, basename(input.worktree), ...(input.target ? [input.target] : [])] });
}

/** A named read-only reviewer is launched once; the coordinator accepts its exact report separately. */
export async function main(argv: string[]): Promise<number> {
  const [action, ...args] = argv;
  if (argv.length === 1 && ["help", "--help", "-h"].includes(action!)) { console.log(usage); return 0; }
  if (action === "run-owned" && args.length === 1) {
    await runDetachedReview(args[0]!, (input, directory) => {
      authorizeReview(input);
      return runManagedReviewer(input, undefined, { directory });
    });
    return 0;
  }
  if (action !== "run" && action !== "accept" && action !== "qa-guide" && action !== "status" && action !== "follow-up") throw new Error(usage);
  const keys = {
    accept: ["helper", "report"],
    "qa-guide": ["helper", "worktree", "writer-thread", "model", "brief"],
    run: ["helper", "worktree", "role", "model", "effort", "capabilities", "brief", "agent-definition", "target"],
    status: ["review-dir"],
    "follow-up": ["session-id", "brief"],
  }[action];
  const options: Record<string, typeof stringOption | { type: "boolean" }> =
    Object.fromEntries(["orch-dir", ...keys].map(key => [key, stringOption]));
  if (action === "run") options.detach = { type: "boolean" };
  const { values } = parseArgs({ args, options });
  const required = (key: keyof typeof values): string => {
    const value = values[key];
    if (typeof value !== "string" || !value.trim()) throw new Error("Missing --" + key + "\n" + usage);
    return value;
  };
  const orchDir = required("orch-dir");
  if (action === "status") {
    const state = detachedReviewStatus(orchDir, required("review-dir"));
    console.log(JSON.stringify(state));
    return state.status === "failed" ? 1 : 0;
  }
  if (action === "follow-up") {
    console.log(JSON.stringify(await followUpManagedReviewer({ orchDir, threadId: required("session-id"), brief: required("brief") })));
    return 0;
  }
  const helper = required("helper");
  if (!/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(helper)) throw new Error("Use a simple, unique reviewer helper name");
  if (action === "accept") {
    console.log(JSON.stringify(await acceptManagedReviewer({ orchDir, helper, report: required("report") })));
  } else {
    const model = required("model");
    if (!isModelName(model)) throw new Error("Invalid reviewer model");
    if (action === "qa-guide") {
      console.log(JSON.stringify(await launchQaGuide({ orchDir, helper, model, worktree: required("worktree"),
        writerThread: required("writer-thread"), brief: required("brief") })));
      return 0;
    }
    const worktree = required("worktree");
    const review = { orchDir, helper, worktree, ...(values.target ? { target: required("target") } : {}) };
    authorizeReview(review);
    const input = { ...review, model,
      role: required("role"), capabilities: required("capabilities"), brief: required("brief"),
      ...(values.effort ? { effort: required("effort") } : {}),
      ...(values["agent-definition"] ? { agentDefinition: required("agent-definition") } : {}) };
    console.log(JSON.stringify(values.detach ? await launchDetachedReview(input, fileURLToPath(import.meta.url)) : await runManagedReviewer(input)));
  }
  return 0;
}

runFromCanonicalEntry(import.meta.url, main);
