import { PLAYWRIGHT_FAILURE } from "./cloud-playwright-reporter.mjs";
import { createHash } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { REDACTED, redactLines, redactRecord, redactSecrets } from "./cloud-redaction.mjs";

const LIMIT = 4 * 1024 * 1024;
const TAIL_MAX = 128 * 1024;
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const CHANNELS = ["stdout", "stderr"];

/** Validate plain, exact marker lines before embedding them in a launch. */
export function streamMarkers(markers = []) {
  if (!Array.isArray(markers) || markers.length > 16 || markers.some(marker =>
    !marker || !/^[\w.-]{1,50}$/.test(marker.name ?? "") || ![marker.start, marker.end].every(line =>
      typeof line === "string" && line.length > 0 && line.length <= 180 && !/[\r\n\0]/.test(line)) || marker.start === marker.end)
    || new Set(markers.map(({ name }) => name)).size !== markers.length) {
    throw new Error("streamMarkers requires distinct names and two distinct literal marker lines per section");
  }
  return markers.map(({ name, start, end }) => ({ name, start, end }));
}

/** The one line that a marked section of a retained stream holds, or null when the section is missing or incomplete. */
export function markedLine(text, { start, end }) {
  const rows = text.split("\n");
  const begin = rows.indexOf(start);
  return begin >= 0 && rows[begin + 2] === end ? rows[begin + 1] : null;
}

/** Retain a whole redacted stream, or its tail plus complete named sections within the artifact limit. */
export function retainPrivateStream(stream, { markers = [], secrets = [], count = 1 } = {}) {
  const allowance = Math.floor(LIMIT / (2 * count));
  const tailLimit = Math.min(TAIL_MAX, Math.floor(allowance / 2));
  const sections = [];
  const active = new Map();
  const fd = openSync(stream.file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let full = [], tail = [], tailBytes = 0, total = 0, sectionBytes = 0, omittedSections = 0;
  let pending = "";
  let overflow = false, lineClipped = false;
  const hashRead = createHash("sha256");
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(64 * 1024);
  function consume(raw, ended) {
    const plain = raw.replace(/\r?\n$/, "");
    const withoutKnown = text => secrets.reduce((value, secret) => value.replaceAll(secret, REDACTED), text);
    const clean = text => redactSecrets(withoutKnown(text));
    // A record has to come back as JSON, so a marked JSON line is redacted value by value.
    const record = active.size ? redactRecord(plain, text => redactLines(withoutKnown(text))) : null;
    let sanitized;
    if (plain.startsWith(PLAYWRIGHT_FAILURE)) {
      try {
        const { title, error } = JSON.parse(plain.slice(PLAYWRIGHT_FAILURE.length));
        sanitized = PLAYWRIGHT_FAILURE + JSON.stringify({ title: clean(String(title)), error: clean(String(error)) }) + "\n";
      } catch { sanitized = "[incomplete Playwright diagnostic]\n"; }
    } else sanitized = record === null ? clean(raw) : record + raw.slice(plain.length);
    const data = Buffer.from(sanitized);
    total += data.length;
    if (full && total <= allowance) full.push(data);
    else full = null;
    tail.push(data);
    tailBytes += data.length;
    while (tail.length && tailBytes - tail[0].length >= tailLimit) tailBytes -= tail.shift().length;
    for (const marker of markers) {
      if (plain === marker.start && !active.has(marker.name)) active.set(marker.name, { parts: [], bytes: 0 });
      const section = active.get(marker.name);
      if (!section) continue;
      section.bytes += data.length;
      if (section.bytes + sectionBytes <= allowance - tailLimit) section.parts.push(data);
      else section.parts = [];
      if (plain === marker.end && ended) {
        if (section.parts.length) {
          sectionBytes += section.bytes;
          sections.push({ name: marker.name, data: Buffer.concat(section.parts).toString("base64") });
        } else omittedSections++;
        active.delete(marker.name);
      }
    }
  }
  function processText(text) {
    const parts = text.split("\n");
    for (const [index, part] of parts.entries()) {
      pending += part;
      if (pending.length > LIMIT) { overflow = true; lineClipped = true; pending = pending.slice(-LIMIT); }
      if (index === parts.length - 1) break;
      consume((overflow ? "[oversized output line clipped]\n" : "") + pending + "\n", true);
      pending = "";
      overflow = false;
    }
  }
  try {
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null));) {
      const chunk = buffer.subarray(0, n);
      hashRead.update(chunk);
      processText(decoder.write(chunk));
    }
    processText(decoder.end());
    if (pending) consume((overflow ? "[oversized output line clipped]\n" : "") + pending, true);
  } finally { closeSync(fd); }
  if (hashRead.digest("hex") !== stream.sha256) throw new Error("private lane stream changed during publication");
  const bytes = !lineClipped && full ? Buffer.concat(full) : Buffer.concat(tail, tailBytes).subarray(-tailLimit);
  const truncated = !full || lineClipped;
  return { sourceSha256: stream.sha256, sourceBytes: stream.bytes, sha256: hash(bytes), data: bytes.toString("base64"),
    ...(truncated ? { truncated: true, tailBytes: bytes.length, sections, omittedSections: omittedSections + active.size } : {}),
    ...(!truncated && hash(bytes) !== stream.sha256 ? { redacted: true } : {}) };
}

/** Check the report's bytes against the fixed-width outcome record before saving private files beside the receipt. */
export function materializePrivateStreams(directory, lanes, retained) {
  if (!retained) return lanes;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return lanes.map((lane, index) => {
    const attachments = {};
    for (const channel of CHANNELS) {
      const entry = retained[`lane${index}`]?.[channel];
      if (!entry) continue;
      const source = lane.privateStreams?.[channel] ?? (channel === "stdout" ? lane.combinedOutput : null);
      const bytes = Buffer.from(entry.data, "base64");
      if (entry.sourceSha256 !== source?.sha256 || entry.sourceBytes !== source.bytes || hash(bytes) !== entry.sha256 ||
          (!entry.truncated && !entry.redacted && entry.sha256 !== source.sha256)) throw new Error("private stream does not match its recorded digest");
      const file = path.join(directory, `${index}.${channel}`);
      writeFileSync(file, bytes, { mode: 0o600 });
      const sections = (entry.sections ?? []).map(({ name, data }, position) => {
        const section = path.join(directory, `${index}.${channel}.section-${position}`);
        writeFileSync(section, Buffer.from(data, "base64"), { mode: 0o600 });
        return { name, file: section };
      });
      const notice = entry.truncated ? `Stream truncated. Retained ${entry.tailBytes} tail bytes and ${sections.length} marked sections.` +
        (entry.omittedSections ? ` ${entry.omittedSections} sections exceeded the limit or lacked an end marker.` : "") : undefined;
      attachments[channel] = { file, bytes: bytes.length, sha256: entry.sha256, sourceSha256: entry.sourceSha256, sections,
        ...(notice ? { notice } : {}), ...(entry.redacted ? { redacted: true } : {}) };
    }
    return Object.keys(attachments).length ? { ...lane, streamAttachments: attachments } : lane;
  });
}
