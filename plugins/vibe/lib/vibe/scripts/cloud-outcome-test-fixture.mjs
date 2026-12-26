import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { validationReceiptName } from "./cloud-receipts.mjs";
import { encodeOutcomes, outcomeLine } from "./cloud-outcome-artifact.mjs";

const requestKey = request => createHash("sha256").update(JSON.stringify(request)).digest("hex");
const emptyStream = { bytes: 0, sha256: createHash("sha256").digest("hex") };

/** Simulate the result carrier selected by a new validation, bound to the fixture's exact request. */
export function machineTestReport(request, codes, repository = request.repository) {
  return outcomeLine(machineTestOutcomes(request, codes, repository));
}

export function machineTestOutcomes(request, codes, repository = request.repository) {
  const lanes = codes.map(exitCode => ({exitCode,privateStreams:{stdout:emptyStream,stderr:emptyStream}}));
  return encodeOutcomes({key:requestKey(request),commit:request.commit,repository,host:"vm",directory:"/tmp/vibe-lane-results-a1b2c3",lanes});
}

/** Read the JSON bytes the brief writes before invoking the pinned host. */
export function readHostPlan(brief) {
  const match = /writeFileSync\([^\n]+\)'.*\.input\.json '(\{[\s\S]+?\n\})'(?:\n|$)/.exec(brief);
  if (match) return JSON.parse(match[1].replaceAll("'\"'\"'", "'"));
  const heredoc = /<<'VIBE_HOST_PLAN'\n([\s\S]+?)\nVIBE_HOST_PLAN(?:\n|$)/.exec(brief);
  if (heredoc) return JSON.parse(heredoc[1]);
  const legacy = /^node (?!-)\S+ '(\{.+\})'$/m.exec(brief);
  if (!legacy) throw new Error("The brief must write a readable host plan");
  return JSON.parse(legacy[1].replaceAll("'\"'\"'", "'"));
}

/** Put a Linux `timeout`, and a `git` whose GitHub remote is the local `origin` for `verbs`, in a cloud session's `bin`. */
export function cloudSessionTools(bin, { origin, repository, verbs = "ls-remote|push" }) {
  const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(path.join(bin, "timeout"), '#!/bin/sh\nshift 2\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(path.join(bin, "git"), `#!/bin/sh
for word in "$@"; do
  case "$word" in ${verbs}) exec "${git}" -c "url.${origin}.insteadOf=https://github.com/${repository}.git" "$@" ;; esac
done
exec "${git}" "$@"
`, { mode: 0o755 });
  return git;
}

/** Replay a real archived provider transcript through its original, pre-machine receipt. */
export function seedArchivedValidation(request, sessionId, routineId) {
  const digest=requestKey(request);
  const file=path.join(request.worktree,".git",validationReceiptName(request.commit,digest));
  writeFileSync(file,JSON.stringify({provider:"claude",runId:sessionId,taskId:sessionId,routineId,sessionId,
    commit:request.commit,status:"completed",startedAt:"2026-11-10T23:39:41Z",requestDigest:digest}));
}
