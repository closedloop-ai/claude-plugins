import { isDeepStrictEqual } from "node:util";

const FIELD_LABELS = {
  recipe: "command",
  selection: "environment",
  issuer: "runner",
};

/**
 * Compare a runner's execution facts with the bindings required by its consumer.
 * Each transport must verify its own issuer and retained artifacts before using the facts.
 */
export function laneExecutionProblem(expected, actual, { requirePass = false } = {}) {
  for (const [field, value] of Object.entries(expected)) {
    if (!Object.hasOwn(actual, field) || !isDeepStrictEqual(value, actual[field])) {
      return `${FIELD_LABELS[field] ?? field} differs from its witness`;
    }
  }
  if (requirePass && actual.mode !== "executed") return "the witnessed lane was not executed";
  if (requirePass && actual.exitCode !== 0) return `the witnessed run exited ${actual.exitCode}, not a pass`;
  return null;
}
