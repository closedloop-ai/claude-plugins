import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { proseLines } from "../../plugins/vibe/shared/markdown-lines.mjs";

const CORE = "plugins/vibe-core/";
const MANIFESTS = [`${CORE}.claude-plugin/plugin.json`, `${CORE}.codex-plugin/plugin.json`];
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });

/** Read disclosure prose while ignoring comments, quoted headings and fenced examples. */
function disclosureSections(body) {
  const sections = new Map();
  let title;
  const visible = body.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  for (const [, line] of proseLines(visible)) {
    const heading = /^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (heading) {
      title = heading[1].toLowerCase();
      if (!sections.has(title)) sections.set(title, []);
    } else if (title && !/^\s*>/.test(line)) sections.get(title).push(line.trim());
  }
  return title => (sections.get(title) ?? []).join(" ").trim();
}

/** The release can change either manifest's metadata, but replacing versions alone changes no hook payload. */
function manifestContent(commit, file) {
  const entries = git("ls-tree", commit, "--", file);
  if (!entries.trim()) return null;
  const { version, ...metadata } = JSON.parse(git("show", `${commit}:${file}`));
  return { version, metadata };
}

function checkPullRequest({ base, head, body }) {
  if (![base?.sha, head?.sha].every(sha => typeof sha === "string" && /^[a-f0-9]{40}$/i.test(sha))) {
    throw new Error("The pull request event needs exact base and head commit IDs.");
  }
  const ancestor = git("merge-base", base.sha, head.sha).trim();
  const files = git("diff", "--name-only", "-z", "--no-renames", ancestor, head.sha, "--", CORE).split("\0").filter(Boolean);
  if (!files.length) {
    console.log("No vibe-core changes.");
    return;
  }

  console.log("Changed vibe-core files:", files.map(file => JSON.stringify(file)).join(", "));
  const manifests = MANIFESTS.map(file => [manifestContent(ancestor, file), manifestContent(head.sha, file)]);
  if (files.every(file => MANIFESTS.includes(file)) &&
      manifests.every(([before, after]) => isDeepStrictEqual(before?.metadata, after?.metadata)) &&
      manifests.some(([before, after]) => before?.version !== after?.version)) {
    throw new Error("vibe-core has a version-only change. Keep its previous version when the hook package is unchanged.");
  }

  const section = disclosureSections(typeof body === "string" ? body : "");
  const reason = section("why vibe-core changed");
  const note = section("codex hook re-approval");
  const problems = [
    !/[a-z]{3}.*[a-z]{3}/i.test(reason) && 'Add a "Why vibe-core changed" heading and explain what the hook bundle itself must change.',
    (!/\bCodex\b/i.test(note) || !/\bhooks?\b/i.test(note) || !/\b(?:re[- ]?approv\w*|approv\w*\b.*\bagain)\b/i.test(note)) &&
      'Add a "Codex hook re-approval" heading stating that operators may need to re-approve Codex hooks.',
  ].filter(Boolean);
  if (problems.length) throw new Error(problems.join("\n"));
}

try {
  const event = JSON.parse(readFileSync(process.argv[2] ?? process.env.GITHUB_EVENT_PATH, "utf8"));
  checkPullRequest(event.pull_request);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
