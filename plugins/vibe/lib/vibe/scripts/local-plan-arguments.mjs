import { parseArgs } from "node:util";

/** The tool and shell guard parse the same options and positional subcommand. */
export function localPlanArguments(args) {
  return parseArgs({ args, allowPositionals: true, tokens: true, options: {
    worktree: { type: "string" }, "request-id": { type: "string" }, kind: { type: "string" }, from: { type: "string" },
  } });
}
