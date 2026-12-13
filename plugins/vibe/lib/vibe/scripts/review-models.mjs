import { defaultClaudeAgentModel } from "../../../skills/vibe/scripts/agent-models.mjs";

/** Fable model IDs supported for an explicitly opted-in independent review. */
export const FABLE_REVIEW_MODELS = Object.freeze(["claude-fable-5-2"]);

/** Match the default review family when the runtime reports the alias or a versioned model ID. */
export function isDefaultClaudeReviewModel(model) {
  const family = defaultClaudeAgentModel("vibe-adversarial-reviewer");
  return model === family || (typeof model === "string" && model.startsWith(`claude-${family}-`));
}
