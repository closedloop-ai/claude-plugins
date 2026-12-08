// PreToolUse guard for SendMessage: a fleet orchestrator told the operator's liaison "there is no limit" on review
// rounds while the program's rulings recorded "one final review round per PR" (2026-12-08), and earlier ruled on a
// parser edge case in chat without reading the ticket's criteria (2026-11-18). A message to the liaison
// (OPERATOR_LIAISON in config.env, else a recipient named liaison or operator) that states a rule, limit or process
// ("vibe allows", "no limit", "the rule is", "is allowed", "not allowed") is refused until a `claim` rulings lookup
// from the last 15 minutes is on record (rulings-check.mjs --lookup --action claim). It applies only in a chat bound
// to a fleet program that keeps a rulings.md.
//
// Runs from pre-tool-use.mjs.

import { boundProgramDir, claimProblem } from "../lib/fleet-orchestrator/scripts/rulings-lookup.mjs";
import { deny } from "./hook-dispatch.mjs";

/** The deny result for a rule statement to the liaison with no recent claim lookup, or null. */
export function rulingsClaimGuard(event, env = process.env) {
  const input = event?.tool_input;
  if (typeof input?.message !== "string") return null;
  const orchDir = boundProgramDir(env, event?.session_id);
  if (!orchDir) return null;
  const problem = claimProblem({ orchDir, recipient: input.to, message: input.message });
  return problem ? deny(problem) : null;
}
