#!/usr/bin/env node
// Prints "claude-usage <label> session=<band> week=<band>" (plus `resets=<when>` for a HIGH band) from `claude -p "/usage"`,
// or "claude-usage <label> unreadable READFAIL". Claude usage is readable: the command prints lines such as
//   Current session: 51% used · resets Oct 22 at 12:39pm (America/Chicago)
//   Current week (all models): 69% used · day 4 of 7 · resets Oct 27 at 9am (America/Chicago)
// Bands follow the Codex usage line (usageBand from ratelimit.mjs, USAGE_HIGH_PERCENT), so ordinary use is
// not a watcher event. The command runs at most once per CLAUDE_USAGE_SECONDS (default 600); between runs
// the last line is reused from <workDir>/claude-usage.txt.
//
// Usage: claude-usage.mjs <workDir> [label] [--source <name>] [--json]   (CLAUDE_BIN overrides the claude binary)
// --json prints `{ line, reading }`, the reading only when this run probed, so snapshot.sh can record another
// machine's reading in its own program (as it does with ratelimit.mjs --json).
// The probe runs with --no-session-persistence: nobody resumes or analyzes it, and a saved transcript is
// imported into the Codex app's sidebar as an "Imported session" chat.

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { highUsagePercent, usageBand } from './ratelimit.mjs';
import { claudeFallback, DEFAULT_CLAUDE_USAGE_INTERVAL_SECONDS, recordUsageReading, writeUsageText } from './usage-state.mjs';
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { readLaunches } from "../../../lib/vibe/scripts/isolated-launch.mjs";

const { resolveWorkDir } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");

const LINE = /^[ \t]*Current (session|week \(all models\)):[ \t]*(\d+(?:\.\d+)?)%[ \t]*used[ \t]*(?:·(.*))?$/gim;
export const DEFAULT_INTERVAL_SECONDS = DEFAULT_CLAUDE_USAGE_INTERVAL_SECONDS;
const USAGE_ARGS = ['-p', '--no-session-persistence', '/usage'];

/** The session and all-models weekly percentages and reset times in `/usage` output, or null when absent. */
export function parseUsage(text) {
  const found = {};
  for (const match of String(text ?? '').matchAll(LINE)) {
    const key = match[1].toLowerCase().startsWith('session') ? 'session' : 'week';
    // Other parts, such as "day 4 of 7", can stand around the reset time.
    const resets = (match[3] ?? '').split('·').map((part) => /^\s*resets\s+(.+?)\s*$/i.exec(part)?.[1]).find(Boolean);
    found[key] = { used: Number(match[2]), resets: resets ?? null };
  }
  return found.session || found.week ? found : null;
}

/** The monitor line for parsed usage. */
export function claudeUsageLine(label, usage, high = highUsagePercent(), metadata = null) {
  const suffix = metadata ? ` read=${metadata.readAt} source=${metadata.source}` : '';
  if (!usage) return `claude-usage ${label} unreadable READFAIL${suffix}`;
  const band = (part) => (part ? usageBand(part.used, high) : 'unknown');
  const high_ = (part) => part && part.used >= high;
  const when = high_(usage.session) ? usage.session.resets : high_(usage.week) ? usage.week.resets : null;
  const resets = when ? ` resets=${when.replace(/\s+/g, '_')}` : '';
  return `claude-usage ${label} session=${usage.session ? band(usage.session) : "not-reported"} week=${band(usage.week)}${resets}${suffix}`;
}

/** Convert the documented timeout to Node timer milliseconds. */
export function usageTimeoutMilliseconds(seconds) {
  const milliseconds = Number(seconds) * 1000;
  return Number.isInteger(milliseconds) && milliseconds > 0 && milliseconds <= 2_147_483_647 ? milliseconds : 90_000;
}

function cachedLine(file, label, maxAgeSeconds, now = Date.now()) {
  try {
    const age = now - statSync(file).mtimeMs;
    if (age < 0 || age >= maxAgeSeconds * 1000) return null;
    const line = readFileSync(file, 'utf8').trim();
    if (!line.startsWith(`claude-usage ${label} `)) return null;
    if (line.includes(' failed=')) {
      const goodAge = now - Date.parse(/ read=(\S+)/.exec(line)?.[1]);
      if (!(goodAge >= 0 && goodAge < maxAgeSeconds * 2000)) return null;
    }
    return line;
  } catch {}
  return null;
}

/**
 * Ask for the usage without the person's settings, and with them only when those launches fail. An answer that came but
 * cannot be read is final: other settings do not change its text. One timeout covers it all.
 */
function probeUsage() {
  const deadline = Date.now() + usageTimeoutMilliseconds(process.env.CLAUDE_USAGE_TIMEOUT_SECONDS);
  for (const launch of readLaunches({ home: homedir(), env: process.env }).launches) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) return null;
    try {
      return parseUsage(execFileSync(process.env.CLAUDE_BIN || 'claude', [...launch.args, ...USAGE_ARGS], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, killSignal: 'SIGKILL',
      }));
    } catch {}
  }
  return null;
}

function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: { source: { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const [workDir, label = 'local'] = positionals;
  if (!workDir) {
    process.stderr.write('Usage: claude-usage.mjs <workDir> [label] [--source <name>]\n');
    process.exit(2);
  }
  const resolved = resolveWorkDir(workDir).dir;
  const file = join(resolved, 'claude-usage.txt');
  const configuredInterval = Number(process.env.CLAUDE_USAGE_SECONDS);
  const interval = Number.isFinite(configuredInterval) && configuredInterval > 0 ? configuredInterval : DEFAULT_INTERVAL_SECONDS;
  let line = cachedLine(file, label, interval);
  let reading = null;
  if (!line) {
    const usage = probeUsage();
    const readAt = new Date().toISOString();
    const source = values.source ?? 'claude-usage';
    const raw = claudeUsageLine(label, usage, highUsagePercent(), { readAt, source });
    reading = { runtime: 'claude', machine: label, source, status: usage ? 'ok' : 'readfail', readAt, line: raw, weekUsed: usage?.week?.used, weekResets: usage?.week?.resets };
    line = recordUsageReading(resolved, reading,
      (entry) => {
        const fallback = claudeFallback(entry, interval);
        const display = fallback ? `${fallback.line} failed=${entry.latest.readAt}` : entry.latest.line;
        writeUsageText(file, `${display}\n`);
        return display;
      });
  }
  console.log(values.json ? JSON.stringify({ line, ...(reading ? { reading } : {}) }) : line);
}

if (isEntryPoint(import.meta.url)) main();
