// The commit a cloud session makes of its result file, and what vibe says when a pushed commit skipped the repository's
// hooks or credits an AI tool. On Dec 25 2026 a session was told to keep a hashed file unedited, saw that the formatter
// in the pre-commit hook would change it, and committed with --no-verify and a co-author line. The session now runs two
// complete commands: the hooks may reformat the file, and the hash is of the file as committed.

import { silencesHooks, skipsHooks } from "../../../hooks/shell-safety-guard.mjs";
import { aiAttribution, importedMessage } from "./cloud-identity.mjs";
import { resultMessage } from "./cloud-outcome-artifact.mjs";
import { typedCommands } from "./cloud-validation-log.mjs";
import { policyAdvisory } from "./policy-advisory.mjs";
import { redactSecrets } from "./secret-redaction.mjs";
import { git } from "./session-record.mjs";

const COMMAND_CHARS = 200;

/** The brief's lines that commit and push the result file. */
export function resultCommitInstruction({ path, branch }, requestKey) {
  const [subject, trailer] = resultMessage(requestKey);
  return [
    "Publish that file with the next two commands, each in its own Bash call, exactly as written: the message is complete. Let the repository's commit and push hooks run to their end. A hook may reformat the file. That is expected, because the second command prints the result commit and the SHA-256 of the file as committed. If a hook rewrote the file and stopped the commit, run the first command once more. If a hook refuses for another reason, change nothing and report its output.",
    `\`git add -- ${path} && git commit -m "${subject}" -m "${trailer}"\``,
    `\`git push origin HEAD:refs/heads/${branch} && git rev-parse HEAD && git show HEAD:${path} | shasum -a 256\``,
  ];
}

/** Whether a result commit's message is the one its request asked for, with any tool attribution left out. */
export function isResultMessage(message, requestKey, { keyed }) {
  const own = importedMessage(message);
  const [subject, trailer] = resultMessage(requestKey);
  return own === `${subject}\n\n${trailer}` || (!keyed && own === subject);
}

/** The first command a session typed that skipped the repository's hooks, or null. */
export function skippedHooks(log) {
  const command = typedCommands(log).find((typed) => skipsHooks(typed) || silencesHooks(typed));
  return command ? redactSecrets(command).slice(0, COMMAND_CHARS) : null;
}

/** Warn for each problem in how pushed result commits were made. The result is kept either way. */
export function reportResultCommits(worktree, commits, skipped) {
  const warn = (found) => policyAdvisory({ code: "CLOUD_RESULT_COMMIT", worktree, found,
    suggest: "the result is kept; run the repository's checks on that commit before building on it, and leave the line out of any commit made from it" });
  if (skipped) warn(`the cloud session skipped the repository's hooks: ${skipped}`);
  for (const commit of commits) {
    let message;
    try { message = git(worktree, ["show", "-s", "--no-show-signature", "--format=%B", commit]); }
    catch { continue; } // The reader that fetched the commit already reports one it cannot read.
    const lines = aiAttribution(message);
    if (lines.length) warn(`result commit ${commit.slice(0, 12)} credits an AI tool: ${lines.join("; ")}`);
  }
}
