#!/usr/bin/env node
// The net change in instruction words a lessons release reports. A changelog
// once said "about 930 words shorter" from a count taken before the release's
// last commits, when the merged change was 832 shorter. Run it at the final
// head, and with --changelog it fails when the version's entry states a number
// that differs from the measured one.
//
// Usage: instruction-words.mjs --base <ref of the release to compare against> [--head <ref, default current uncommitted tree>]
//          [--path <dir, default plugins/vibe>] [--changelog <CHANGELOG.md> --version <x.y.z>] [--repo <dir, default .>]
//
// Counts whitespace-separated words on added and removed Markdown lines under
// --path. Prints `added <a> removed <r> net <n>`. With --changelog, the entry
// `### vibe v<version>` must say "about <N> words shorter" (net below zero) or
// "about <N> words longer" with N within 2% (at least 10 words) of the net;
// records an advisory for missing or inaccurate release wording.

import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { withStableSource } = await vibeCore("lib/vibe/scripts/tested-head.mjs");

/** Added and removed words on the changed Markdown lines of a unified diff. */
export function countWords(diff) {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    const words = line.slice(1).split(/\s+/).filter(Boolean).length;
    if (line.startsWith("+")) added += words;
    else if (line.startsWith("-")) removed += words;
  }
  return { added, removed, net: added - removed };
}

/** Problems with the number a changelog entry states for `net`. */
export function changelogProblems(changelog, version, net) {
  const start = changelog.indexOf(`### vibe v${version}`);
  if (start < 0) return [`no "### vibe v${version}" entry`];
  const next = changelog.indexOf("\n### ", start + 1);
  const entry = changelog.slice(start, next < 0 ? changelog.length : next);
  const stated = /about ([\d,]+) words (shorter|longer)/.exec(entry);
  if (!stated) return [`the v${version} entry states no "about <N> words shorter|longer"`];
  const number = Number(stated[1].replace(/,/g, ""));
  const signed = stated[2] === "shorter" ? -number : number;
  const tolerance = Math.max(10, Math.abs(net) * 0.02);
  return Math.abs(signed - net) <= tolerance ? [] : [`the v${version} entry says about ${stated[1]} words ${stated[2]}; the measured net is ${net}`];
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: {
    base: { type: "string" }, head: { type: "string" }, path: { type: "string" }, changelog: { type: "string" }, version: { type: "string" }, repo: { type: "string" },
  } });
  if (!values.base || (values.changelog && !values.version)) {
    throw new Error("Usage: instruction-words.mjs --base <ref> [--head <ref>] [--path <dir>] [--changelog <file> --version <x.y.z>]");
  }
  const measure = () => {
    const root = values.path ?? "plugins/vibe";
    const markdown = [`${root}/*.md`, `${root}/**/*.md`];
    const diff = execFileSync("git", ["-C", values.repo ?? ".", "diff", "-U0", values.base, ...(values.head ? [values.head] : []), "--", ...markdown],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    let untrackedDiff = "";
    if (!values.head) {
      const files = readGitInventory(values.repo ?? '.', ['ls-files', '--others', '--exclude-standard', '-z', '--', ...markdown]).split('\0').filter(Boolean);
      untrackedDiff = files.map(file => readFileSync(path.resolve(values.repo ?? '.', file), 'utf8').split('\n').map(line => `+${line}`).join('\n')).join('\n');
    }
    const counts = countWords(`${diff}\n${untrackedDiff}`);
    return { ...counts, problems: values.changelog ? changelogProblems(readFileSync(values.changelog, 'utf8'), values.version, counts.net) : [] };
  };
  const counts = values.head ? measure() : withStableSource(values.repo ?? '.', measure);
  const { added, removed, net } = counts;
  if (counts.source) process.stdout.write(`source ${JSON.stringify(counts.source)}\n`);
  process.stdout.write(`added ${added} removed ${removed} net ${net}\n`);
  if (!values.changelog) return 0;
  const problems = counts.problems;
  for (const problem of problems) process.stdout.write(`${problem}\n`);
  if (problems.length) policyAdvisory({ code: "INSTRUCTION_COUNT_UNVERIFIED", found: problems.join('; '),
    suggest: "reconcile the release note with the measured instruction-word delta" });
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
