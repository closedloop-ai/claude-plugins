import { closeSync, createReadStream, openSync, readFileSync, readdirSync, readSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import path from "node:path";
import { commandSegments } from "../../../hooks/command-segments.mjs";

const modelId = (value) => /^[\w.-]+$/.test(value ?? "") ? value : "";
const roles = [
  ["code", "codeModel", /\b(?:code|implementation|sol)\b/i],
  ["exploration", "explorerModel", /\b(?:explor\w*|terra)\b/i],
];

/** Add the program's role assignments and report missing or misassigned IDs in a delegating lead's brief. */
export function leadWorkerBrief(brief, { codeModel, explorerModel, leadModel } = {}) {
  if (!/(?:^\s*Delegates:\s*yes\b|\bspawn_agent\b|\bdelegat\w* (?:to |the )?(?:sub-?agents|workers)\b)/im.test(brief)) {
    return { brief, problems: [] };
  }
  const models = { codeModel, explorerModel };
  const assignments = [];
  const problems = [];
  for (const [role, field, namesRole] of roles) {
    const model = modelId(models[field]);
    if (!model || model === leadModel) {
      problems.push(`${role} has no distinct worker model in the program configuration`);
      continue;
    }
    if (!brief.split("\n").some(line => namesRole.test(line) && line.split(/[^\w.-]+/).includes(model))) {
      problems.push(`${role} role needs model ${model}`);
    }
    assignments.push(`${role}: ${model}`);
  }
  if (modelId(leadModel)) assignments.push(`lead only: ${leadModel}`);
  return { brief: assignments.length ? `${brief.trimEnd()}\n\nDelegated roles — ${assignments.join("; ")}.` : brief, problems };
}

function record(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function readMetadata(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const chunk = Buffer.alloc(16_384);
    const parts = [];
    for (let offset = 0; offset < 1024 * 1024; offset += chunk.length) {
      const length = readSync(fd, chunk, 0, chunk.length, offset);
      const newline = chunk.subarray(0, length).indexOf(10);
      parts.push(Buffer.from(chunk.subarray(0, newline < 0 ? length : newline)));
      if (newline >= 0 || length < chunk.length) {
        const entry = record(Buffer.concat(parts).toString("utf8"));
        return entry?.type === "session_meta" ? entry.payload : null;
      }
    }
    return null;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function* rolloutFiles(directory, depth = 0) {
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && depth < 3) yield* rolloutFiles(file, depth + 1);
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) yield file;
  }
}

async function* entries(file) {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const entry = record(line);
      if (entry) yield entry;
    }
  } catch { /* A missing or unreadable rollout has no observable activity. */ }
  finally { stream.destroy(); }
}

function explorerTool(entry) {
  if (entry.type !== "response_item") return "";
  const { type, name, arguments: args } = entry.payload ?? {};
  if (type !== "function_call" && type !== "custom_tool_call") return "";
  const tool = name?.split("__").at(-1);
  if (/^(?:apply_patch|write_file|edit_file|create_file|replace_file|file_write)$/.test(tool ?? "")) return tool;
  if (!["exec_command", "shell", "shell_command", "Bash"].includes(tool)) return "";
  const raw = record(args)?.cmd ?? record(args)?.command;
  const command = Array.isArray(raw) ? raw.join(" ") : raw;
  if (typeof command !== "string") return "";
  if (/(?:^|[\s\d])(?:>>?|&>)[ \t]*(?!&|\/dev\/null\b)\S/.test(command)) return tool;
  let segments;
  try { segments = commandSegments(command, { expandShellPayloads: true }); } catch { return ""; }
  return segments.some(({ words }) => {
    const [program, ...operands] = words;
    const executable = path.basename(program ?? "");
    return /^(?:tee|cp|mv|rm|touch|mkdir|make|cmake|ninja|tsc|gradle|mvn|webpack|esbuild|vite)$/.test(executable)
      || (/^(?:npm|pnpm|yarn|bun|npx|uv|pip[3]?|cargo|go|docker|turbo)$/.test(executable)
        && operands.some(word => /^(?:build|install|add|remove|update|publish|package|compile|bundle|tsc|vite|esbuild)$/.test(word)))
      || (/^(?:sed|perl)$/.test(executable) && operands.some(word => /^-\w*i/.test(word)))
      || (/^(?:node|python[\d.]*)$/.test(executable) && /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|write_text|write_bytes)\s*\(/.test(command));
  }) ? tool : "";
}

/** Observe direct child rollouts of the specified live leads. Findings contain identities, never tool arguments. */
export async function leadWorkerFindings(leadIds, { explorerModel, sessions = path.join(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"), "sessions") } = {}) {
  const leads = new Map([...leadIds].map(id => [id, null]));
  if (!leads.size) return [];
  const children = [];
  for (const file of rolloutFiles(sessions)) {
    const meta = readMetadata(file);
    if (typeof meta?.id !== "string") continue;
    if (leads.has(meta.id)) leads.set(meta.id, { file, models: new Set(), childNames: new Map() });
    const spawn = meta.source?.subagent?.thread_spawn;
    if (leads.has(spawn?.parent_thread_id)) children.push({ file, meta, spawn });
  }
  if (!children.length) return [];
  for (const lead of leads.values()) {
    if (!lead) continue;
    const taskNames = new Map();
    for await (const entry of entries(lead.file)) {
      const item = entry.type === "response_item" ? entry.payload : null;
      if (item?.type === "function_call" && item.name?.endsWith("spawn_agent")) {
        const task = record(item.arguments)?.task_name;
        if (task && item.call_id) taskNames.set(item.call_id, task);
      }
      if (item?.type === "function_call_output" && taskNames.has(item.call_id)) {
        const child = record(item.output)?.agent_id;
        if (child) lead.childNames.set(child, taskNames.get(item.call_id));
      }
      if (entry.type === "turn_context" && /(?:^|[.-])astra(?:[.-]|$)/i.test(entry.payload?.model ?? "")) lead.models.add(entry.payload.model);
    }
  }
  const findings = new Set();
  for (const { file, meta, spawn } of children) {
    const lead = leads.get(spawn.parent_thread_id);
    const givenName = lead?.childNames.get(meta.id) ?? spawn.agent_nickname ?? meta.agent_nickname;
    const name = (typeof givenName === "string" ? givenName : meta.id).replace(/[\r\n]/g, " ");
    let model;
    for await (const entry of entries(file)) {
      if (entry.type === "turn_context") {
        model = entry.payload?.model;
        if (lead?.models.has(model)) findings.add(`LEAD-WORKER-ADVISORY ${name}: lead ${spawn.parent_thread_id}, child ${meta.id}, model ${model} inherited the lead's model`);
      }
      if (model && (model === explorerModel || /(?:^|[.-])terra(?:[.-]|$)/i.test(model))) {
        const tool = explorerTool(entry);
        if (tool) findings.add(`LEAD-WORKER-ADVISORY ${name}: lead ${spawn.parent_thread_id}, child ${meta.id}, explorer model ${model} used ${tool}`);
      }
    }
  }
  return [...findings].sort();
}

/** Identify board-owned sessions that can still delegate work. */
export function liveLeadThreads(stateDir, names) {
  if (!stateDir) return [];
  const threads = [];
  for (const name of names) {
    if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) continue;
    try {
      const session = JSON.parse(readFileSync(path.join(stateDir, `${name}.json`), "utf8"));
      if (session.threadId && !session.ended && session.runtime !== "claude") threads.push(session.threadId);
    } catch { /* No readable Codex session yet. */ }
  }
  return threads;
}
