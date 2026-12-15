#!/usr/bin/env node
// Checks a tracker issue write before it is made (operator rulings,
// 2026-10-21, project selection updated 2026-11-19 and 2026-12-02): a new ticket goes in the saved backlog
// project by default, or in the project the person named, a running weekly project included.
// A new ticket is never linked under a parent that is already
// EXECUTED, OBSOLETE, DONE or CANCELED; an issue moves to IN_REVIEW only with the pull request
// that delivers it. Prints one JSON object; exits 0 when the write may go
// ahead and 1 otherwise. Changes nothing.
//
// Usage: ticket-write-check.mjs [--project-name <name>] [--project-end <iso date>]
//          [--parent <SLUG>:<STATUS>]... [--status <status> [--pull-request <url>]] [--today <iso date>]
//
// A sprint project's end comes from `--project-end`, or from a `M/D-M/D` date
// range in its name.

import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { parseArgs } from "node:util";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const CLOSED_PARENT = new Set(["EXECUTED", "OBSOLETE", "DONE", "CANCELED"]);
const RANGE = /(\d{1,2})\/(\d{1,2})\s*-\s*(\d{1,2})\/(\d{1,2})/;
const PULL_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const HALF_YEAR_MS = 183 * DAY_MS;

/** Problems with a ticket write; `parents` are `{slug, status}`, dates are ISO strings. */
export function ticketWriteProblems({ projectName, projectEnd, operation, parents = [], status, pullRequest, today }) {
  const now = Date.parse(today ?? new Date().toISOString().slice(0, 10));
  const problems = parents.filter((parent) => CLOSED_PARENT.has(parent.status))
    .map((parent) => `${parent.slug} is ${parent.status}; a follow-up is never linked under a finished parent, so file it in the saved backlog or the project the person named, without that link`);
  if (operation === "create" && !projectName) {
    problems.push("Name the ticket's project: the saved backlog project ticket-project.mjs ask reports, or the project the person named.");
  }
  if (operation === "create" && status === "IN_PROGRESS") problems.push("Create the ticket first, then use the separate verified work-start transition.");
  // A new ticket's project with no date range never ends, so only a weekly one is checked for its end.
  const undated = operation === "create" && !RANGE.test(projectName ?? "") && projectEnd === undefined;
  if (!undated && (projectName !== undefined || projectEnd !== undefined)) {
    const end = projectEnd === undefined ? endFromName(projectName, now) : Date.parse(projectEnd);
    if (!Number.isFinite(end)) {
      problems.push(`project ${JSON.stringify(projectName)} has no date range; pass --project-end, or file the ticket in the current sprint project`);
    } else if (end + DAY_MS <= now) {
      problems.push(`project ${JSON.stringify(projectName ?? projectEnd)} ended ${new Date(end).toISOString().slice(0, 10)}; set the current sprint project explicitly instead of the default`);
    }
  }
  if (status === "IN_REVIEW" && !PULL_URL.test(pullRequest ?? "")) {
    problems.push("IN_REVIEW needs the pull request that delivers the ticket (--pull-request); without one it stays open");
  }
  return problems;
}

/** The end of a `M/D-M/D` sprint name, in the year that puts it nearest `now`. */
function endFromName(name, now) {
  const match = RANGE.exec(name ?? "");
  if (!match) {
    return Number.NaN;
  }
  const year = new Date(now).getUTCFullYear();
  const startMonth = Number(match[1]);
  const endMonth = Number(match[3]);
  const candidates = [year - 1, year, year + 1].map((startYear) =>
    Date.UTC(endMonth < startMonth ? startYear + 1 : startYear, endMonth - 1, Number(match[4])));
  return candidates.find((end) => Math.abs(end - now) <= HALF_YEAR_MS) ?? candidates[1];
}

function main() {
  const { values } = parseArgs({
    options: {
      "project-name": { type: "string" },
      "project-end": { type: "string" },
      operation: { type: "string" },
      parent: { type: "string", multiple: true },
      status: { type: "string" },
      "pull-request": { type: "string" },
      today: { type: "string" },
    },
  });
  const parents = (values.parent ?? []).map((entry) => {
    const [slug, status] = entry.split(":");
    return { slug, status: (status ?? "").toUpperCase() };
  });
  const problems = ticketWriteProblems({
    projectName: values["project-name"],
    projectEnd: values["project-end"], operation: values.operation,
    parents,
    status: values.status?.toUpperCase(),
    pullRequest: values["pull-request"],
    today: values.today,
  });
  process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, problems }, null, 2)}\n`);
  if (problems.length) policyAdvisory({ code: "TICKET_WRITE_UNVERIFIED", found: problems.join('; '),
    suggest: "read back the ticket and correct the reported fields" });
}

if (isEntryPoint(import.meta.url)) {
  main();
}
