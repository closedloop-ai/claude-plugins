import { redactSecrets } from "./cloud-redaction.mjs";

export const TOOL_REPO = "https://github.com/closedloop-ai/claude-plugins.git";
const SAFE_TOOL_REF = /^refs\/(?:heads|tags)\/[A-Za-z0-9][A-Za-z0-9_.\/-]+$/;

/** Check immutable tooling pins before passing them to Git. */
export function validTool(tool) {
  return /^[a-f0-9]{40}$/.test(tool?.commit ?? "") && SAFE_TOOL_REF.test(tool?.ref ?? "") &&
    !tool.ref.includes("..") && !tool.ref.includes("//") && !tool.ref.endsWith(".lock");
}

/** Both the install and the mutation command address the tool within the lane checkout. */
export const mutationToolDirectory = commit => `.git/vibe-mutation-tool-${commit.slice(0, 16)}`;

/** Install only the pinned tooling revision in the checkout the mutation lanes will use. */
export function installMutationTool(tool, { cwd, env }, run) {
  if (!validTool(tool)) return { exitCode: 1, diagnosis: "mutation runner setup requires a pinned tooling commit and ref" };
  const directory = mutationToolDirectory(tool.commit);
  const commands = [
    ["init", "--quiet", directory],
    ["-C", directory, "fetch", "--no-tags", TOOL_REPO, tool.ref],
    ["-C", directory, "merge-base", "--is-ancestor", tool.commit, "FETCH_HEAD"],
    ["-C", directory, "checkout", "--quiet", "--detach", tool.commit],
  ];
  let result;
  for (const args of commands) {
    result = run("git", args, { cwd, env });
    if (result.exitCode !== 0) {
      const error = result.stderrTail?.trim() || result.diagnosis || result.stdoutTail?.trim();
      return { ...result, diagnosis: redactSecrets(`git ${args.join(" ")} (exit ${result.exitCode})${error ? ": " + error : ""}`) };
    }
  }
  return result;
}
