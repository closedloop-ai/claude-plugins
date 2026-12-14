/** Build a rollout response with Codex CLI's message envelope and content provenance. */
export function codexResponse(text, { role = "user", provenance = role } = {}) {
  return {
    timestamp: "2026-01-01T00:01:00.000Z",
    ordinal: 12,
    type: "response_item",
    payload: {
      type: "message",
      id: "fixture-message",
      role,
      content: [{ type: "input_text", text }],
      internal_chat_message_metadata_passthrough: {
        turn_id: "fixture-turn",
        create_time: 1767225660,
        content_item_kinds: ["unknown"],
        content_item_metadata: [{ provenance: { type: provenance } }],
      },
    },
    metadata: {
      history_sequence: 4,
      sampled_through_sequence: 3,
      retained_source: { id: { message_id: "fixture-message", turn_id: "fixture-turn", role },
        revision: "fixture-revision", complete: true },
      client_authored: false,
      user_input_order: 1,
    },
  };
}

/** Build a resumed turn with the reply recorded solely as a response item. */
export function resumedCodexReply(text) {
  return [
    { type: "event_msg", payload: { type: "thread_settings_applied" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "fixture-turn" } },
    { type: "turn_context", payload: { turn_id: "fixture-turn" } },
    codexResponse(text),
  ];
}
