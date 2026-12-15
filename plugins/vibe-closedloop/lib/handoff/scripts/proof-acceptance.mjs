// Acceptance records for the proof gate (proof-receipts.mjs): a cannot-reproduce
// reason, a feature kind recorded over a bug-report signal, and a ticket command
// that is quoted rather than an instruction. Each is accepted by the operator or
// the fleet orchestrator and cites the program line that says so: the operator's
// in the program rulings file, the orchestrator's in the decisions file beside it
// (fleet-orchestrator references/state.md, Rulings). The citation check is deliberately minimal and
// lives only here, so a stricter ruling-source verifier can replace it.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const ACCEPTERS = new Set(["operator", "fleet-orchestrator"]);
// The file each accepter's record lives in, both in the program directory.
const SOURCE_FILE = { operator: "rulings.md", "fleet-orchestrator": "orchestrator-decisions.md" };
// The documented record lines `- Ruling (<who>, <date>): <decision>` and `- Ruling <date> (<source>): <decision>`.
const RULING_LINE = /^\s*[-*]\s*Ruling\b[^(\n:]*\(([^)\n]+)\):\s*\S/;
// A ruling's source is a person or the orchestrator, never an agent doing the work.
const AGENT_SOURCE = /\b(?:writer|worker|reviewer|verifier|critic|agent)\b/i;

/** Parse a `<rulings file>:<line>` citation into an absolute path and a 1-based line. */
function citation(value) {
  const text = typeof value === "string" ? value.trim() : "";
  const split = text.lastIndexOf(":");
  const file = split > 0 ? text.slice(0, split) : "";
  const line = Number(text.slice(split + 1));
  if (!path.isAbsolute(file) || !Number.isInteger(line) || line < 1) throw new Error("--ruling must be <absolute rulings file>:<line>");
  return { file, line };
}

/** Why a recorded acceptance does not hold for the ticket, or null. */
export function acceptanceProblem(accepted, ticket) {
  if (!accepted) return "it has no acceptance from the operator or the fleet orchestrator";
  if (!ACCEPTERS.has(accepted.by) || typeof accepted.source !== "string" || !accepted.source.trim()) return "its acceptance is not from the operator or the fleet orchestrator";
  const { file, line } = accepted.ruling ?? {};
  if (typeof file !== "string" || !Number.isInteger(line)) return "its acceptance cites no rulings line (--ruling <rulings file>:<line>)";
  if (path.basename(file) !== SOURCE_FILE[accepted.by]) return `the ${accepted.by} acceptance must cite the program's ${SOURCE_FILE[accepted.by]}, not ${path.basename(file)}`;
  if (accepted.by === "fleet-orchestrator" && !existsSync(path.join(path.dirname(file), SOURCE_FILE.operator))) return `the cited ${path.basename(file)} is not in a program directory beside its rulings.md`;
  const text = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/)[line - 1] : undefined;
  if (text === undefined) return `the cited rulings line ${file}:${line} does not exist`;
  const who = RULING_LINE.exec(text)?.[1];
  if (!who || AGENT_SOURCE.test(who) || (accepted.by === "fleet-orchestrator" && !/\borchestrator\b/i.test(who))) return `the cited line ${file}:${line} is not a \`- Ruling (<who>): <decision>\` line from the operator or the orchestrator`;
  if (!ticket) return "the session has no live ticket for the cited ruling to name";
  if (!new RegExp(`\\b${ticket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)) return `the cited ruling ${file}:${line} does not name ${ticket}`;
  return null;
}

/** A new acceptance record, refused unless its citation already holds for the ticket. */
export function acceptanceRecord({ by, source, ruling }, ticket) {
  const accepted = { by, source: typeof source === "string" ? source.trim() : source, ruling: citation(ruling), at: new Date().toISOString() };
  const problem = acceptanceProblem(accepted, ticket);
  if (problem) throw new Error(`the acceptance does not hold: ${problem}`);
  return accepted;
}
