const ENVELOPE = /<(cross-session-message|task-notification|system-reminder|pasted_content)(?=[\t >\r\n]|$)([^<>\r\n]*)|\[SYSTEM NOTIFICATION\b/g;

/**
 * Extract operator text from a flattened harness prompt. For authority-bearing
 * transcript replies, require a standalone message: these strings cannot prove
 * where a pasted or automated payload ended.
 */
export function operatorPrompt(prompt, { standalone = false } = {}) {
  if (typeof prompt !== "string") return "";
  const parts = [];
  const markers = [...prompt.matchAll(ENVELOPE)];
  let start = 0;
  for (const marker of markers) {
    if (marker.index < start) continue;
    if (standalone) return "";
    parts.push(prompt.slice(start, marker.index));

    let [, tag, attributes] = marker;
    let body = marker.index + marker[0].length;
    if (!tag) {
      // The notification preamble is followed by a task envelope. A bare
      // notice has no terminator and owns the rest of the prompt.
      const task = /<task-notification>/g;
      task.lastIndex = body;
      const next = task.exec(prompt);
      if (!next) return parts.join("\n").trim();
      body = task.lastIndex;
      tag = "task-notification";
      attributes = "";
    } else if (prompt[body++] !== ">") {
      return parts.join("\n").trim();
    }

    const id = /\bid="([^"]+)"/.exec(attributes)?.[1];
    const closing = id ? `</${tag} id="${id}">` : `</${tag}>`;
    const first = prompt.indexOf(closing, body);
    if (first < 0) return parts.join("\n").trim();
    // A later envelope of the same kind can delimit this one. Between those
    // openings, take the last closer so earlier copies stay in the body.
    const next = markers.find(candidate => candidate.index >= first + closing.length &&
      candidate[1] === tag);
    const end = prompt.lastIndexOf(closing, next ? next.index - closing.length : undefined);
    start = end + closing.length;
  }
  parts.push(prompt.slice(start));
  return parts.join("\n").trim();
}
