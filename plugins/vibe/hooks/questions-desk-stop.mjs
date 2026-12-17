import path from "node:path";
import { chatBinding, validChat } from "../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import { questionsDesk } from "../lib/fleet-orchestrator/scripts/fleet-home.mjs";
import { codexUserMessage, readTranscript } from "./skill-transcript.mjs";
import { eventCwd } from "./hook-dispatch.mjs";
import { activated } from "./activation.mjs";
import { approvalClaimWarnings, expectationRulings } from "../lib/handoff/scripts/test-expectation-evidence.mjs";
import { policyAdvisory } from "../lib/vibe/scripts/policy-advisory.mjs";

const SEND_TOOL = /^(?:SendMessage|(?:mcp__.+__)?(?:send_message|send_input))$/;
const QUESTION_START = /^(?:please\s+)?(?:what|which|who|where|when|why|how|should|would|could|can|do|does|did|is|are|will|may|shall|have|has|want|prefer|approve|proceed|go ahead)\b/i;
const normalized = text => String(text ?? "").replace(/\s+/g, " ").trim();

function pendingQuestions(message) {
  const prose = message.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, "");
  return prose.split(/\n\s*\n/).flatMap(paragraph => {
    const sentences = paragraph.trim().split(/(?<=[.!?])\s+|\n(?=\s*[-*])/);
    return sentences.flatMap(sentence => {
      const text = sentence.replace(/^\s*(?:[-*]\s+|\d+[.)]\s+)?\**/, "").replace(/\**\s*$/, "");
      return text.endsWith("?") && QUESTION_START.test(text) ? [text] : [];
    });
  });
}

/** Return the outgoing message on a recognized send to this exact desk. */
function sentText(name, input, desk) {
  if (!SEND_TOOL.test(name) || !input || (input.to ?? input.recipient ?? input.target ?? input.id) !== desk) return "";
  const message = input.message ?? input.content ?? input.text;
  return typeof message === "string" ? message : "";
}

function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/** Collect successful sends inside the current native turn only. */
function turnSends(event, desk, runtime) {
  const pending = new Map();
  const sent = [];
  const reset = () => { pending.clear(); sent.length = 0; };
  let currentTurn = runtime !== "codex" || !event.turn_id;
  for (const line of (readTranscript(event.transcript_path) ?? "").split("\n")) {
    const row = parse(line);
    if (runtime === "codex") {
      const item = row?.payload;
      if (row?.type === "event_msg" && ["task_started", "turn_started"].includes(item?.type)) {
        reset();
        currentTurn = !event.turn_id || item.turn_id === event.turn_id;
      }
      if (!currentTurn) continue;
      if (codexUserMessage(row)?.event) reset();
      if (row?.type !== "response_item") continue;
      if (item?.type === "function_call") {
        const text = sentText(item.name, parse(item.arguments), desk);
        if (text) pending.set(item.call_id, text);
      }
      if (item?.type === "function_call_output" && pending.has(item.call_id)) {
        const result = typeof item.output === "string" ? parse(item.output) ?? item.output : item.output;
        if (item.output != null && !result?.isError && !result?.is_error && !result?.error && result?.success !== false) {
          sent.push(pending.get(item.call_id));
        }
        pending.delete(item.call_id);
      }
      continue;
    }
    if (row?.sessionId !== event.session_id || row.isSidechain || row.isMeta) continue;
    const blocks = row.message?.content;
    if (row.type === "user" && (typeof blocks === "string" || Array.isArray(blocks) && blocks.some(block => block.type === "text"))
        && row.toolUseResult === undefined) reset();
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (row.type === "assistant" && block.type === "tool_use") {
        const text = sentText(block.name, block.input, desk);
        if (text) pending.set(block.id, text);
      }
      if (row.type === "user" && block.type === "tool_result" && pending.has(block.tool_use_id)) {
        if (!block.is_error) sent.push(pending.get(block.tool_use_id));
        pending.delete(block.tool_use_id);
      }
    }
  }
  return currentTurn ? sent.map(normalized) : [];
}

/** Record provenance findings without changing the stop decision. */
export function recordWriterApprovalClaims(event, { active = activated, advisory = policyAdvisory } = {}) {
  const worktree = eventCwd(event);
  try {
    if (!approvalClaimWarnings(event.last_assistant_message).length || !active(event)) return;
    for (const claim of approvalClaimWarnings(event.last_assistant_message, expectationRulings(worktree), worktree)) {
      advisory({ code: "UNSOURCED_BEHAVIOR_CLAIM", worktree, found: "Writer report line " + claim.line + ": " + claim.text,
        suggest: "Cite the ticket criterion, PRD, or recorded human ruling" });
    }
  } catch { /* Advisory delivery cannot alter stop behavior. */ }
}

/** Continue a bound orchestrator turn once when an operator question has yet to reach its desk. */
export function questionsDeskStop(event, report, afterOutput, { runtime = event.turn_id ? "codex" : "claude" } = {}) {
  if (event.stop_hook_active || typeof event.last_assistant_message !== "string") return null;
  recordWriterApprovalClaims(event);
  const binding = chatBinding(validChat(event.session_id));
  if (!binding || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(binding.program)) return null;
  const desk = questionsDesk(path.join(binding.home, "programs", binding.program));
  if (!desk) return null;
  const questions = pendingQuestions(event.last_assistant_message);
  if (!questions.length) return null;
  const sends = turnSends(event, desk, runtime);
  const unsent = questions.filter(question => !sends.some(message => message.includes(normalized(question))));
  return unsent.length ? { decision: "block",
    reason: `Forward each of these exact questions to the program's questions desk at ${desk} before ending this turn.\n${unsent.join("\n")}` } : null;
}
