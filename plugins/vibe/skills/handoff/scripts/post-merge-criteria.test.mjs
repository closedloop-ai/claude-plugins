import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bindProvider, git, makeHome } from "../../vibe/scripts/test-fixtures.mjs";
import { auditProblems, verifyPostMergeWaiting } from "./criteria-audit.mjs";

const audit = "| AC-3 | PARTIAL | source-trace | not met yet: waits on #14330 |";
const criteria = [{ id: "AC-3", text: "Clear the sessions after deploy" }];

test("accepts a disclosed post-merge criterion only with verified tracker facts and a sourced ruling", () => {
  const postMerge = new Map([["AC-3", "#14330"]]);
  assert.deepEqual(auditProblems(audit, criteria, null, undefined, { postMerge }), []);
  assert.match(auditProblems(audit, criteria).join("\n"), /#14330/);
  assert.match(auditProblems(audit, criteria, null, undefined, {
    postMerge: new Map([["AC-3", "#123"]]),
  }).join("\n"), /#14330/);
});

test("live post-merge evidence requires an operator ruling, directed open ticket link and disclosed gap", async () => {
  const rule = '- Ruling 2026-11-17 (operator message: chat 05:30Z): "AC-3 is post-merge."';
  const source = { slug: "#13570", id: "source" };
  const followUp = { slug: "#14330", id: "follow-up", status: "TODO" };
  const blocks = { linkType: "BLOCKS", sourceId: source.id, targetId: followUp.id };
  const body = "- AC-3: unmet, pending #14330.";
  const verify = ({ ruling = rule, disclosure = body, target = followUp, link = blocks } = {}) =>
    verifyPostMergeWaiting({ audit, body: disclosure, lead: source.slug, tracker: {
      ticket: async slug => slug === source.slug ? { ...source, version: { content: ruling } } : target,
      blockers: async () => [link],
    } });
  assert.deepEqual(await verify(), new Map([["AC-3", "#14330"]]));
  for (const missing of [
    { ruling: rule.replace("operator message", "orchestrator") },
    { ruling: rule.replace("AC-3", "AC-30") },
    { ruling: rule.replace(": chat 05:30Z", "") },
    { disclosure: `<!-- ${body} -->` },
    { disclosure: "- AC-3: met." },
    { target: null },
    { target: { ...followUp, status: "DONE" } },
    { link: { ...blocks, linkType: "RELATES_TO" } },
    { link: { ...blocks, sourceId: followUp.id, targetId: source.id } },
  ]) assert.equal((await verify(missing)).size, 0);

});

test("an authenticated ticket record can supply the named legacy ruling, but a caller-supplied file cannot", async () => {
  const source = { slug: "#13570", id: "source" };
  const target = { slug: "#14330", id: "target", status: "TODO" };
  const verify = (ticket, program) => verifyPostMergeWaiting({
    audit, program, lead: source.slug, body: "- AC-3: not met until the production cleanup.", operator: "Example Operator",
    tracker: {
      ticket: async slug => slug === source.slug ? ticket : target,
      blockers: async () => [{ linkType: "BLOCKS", sourceId: source.id, targetId: target.id }],
    },
  });
  const callerText = '- Ruling 2026-11-17 (operator message): "#13570 AC-3 is post-merge."';
  assert.deepEqual(await verify(source, callerText), new Map());
  const content = "- Ruling R-AC3-POST-MERGE 2026-11-17 (Example Operator, chat ~05:30Z): AC-3 becomes a post-merge operational step tracked by #14330; it is not met until that cleanup is done after deploy; amends: AC-3";
  assert.deepEqual(await verify({ ...source, version: { content } }, ""), new Map([["AC-3", target.slug]]));
  assert.deepEqual(await verify({ ...source, version: { content: content.replace("Example Operator", "orchestrator") } }, ""), new Map());
});


test("criteria CLI reads the deployed tracker envelope and ignores arbitrary ruling inputs", t => {
  const fixture = makeHome("vibe-post-merge-cli-");
  t.after(fixture.cleanup);
  git(fixture.root, ["init", "-q"], fixture.home);
  const file = (name, content) => {
    const target = join(fixture.root, name);
    writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
    return target;
  };
  file(".git/vibe-session.json", { liveTicket: "ISS-13570", operator: { name: "Example Operator" } });
  const ticket = file("ticket.md", "## Acceptance criteria\n\n- [ ] AC-3: Clear the sessions after deploy.\n");
  const auditFile = file("audit.md", audit.replace("#14330", "ISS-14330"));
  const body = file("body.md", "- AC-3: not met until cleanup.\n");
  const matrix = file("matrix.json", { surfaces: ["none"], inputs: ["none"], flags: [],
    rows: [{ criterion: "AC-3", surface: "none", input: "none", evidence: "recorded cleanup dependency" }] });
  const forged = file("caller-rulings.md", '- Ruling 2026-11-17 (operator message: chat 05:30Z): "ISS-13570 AC-3 is post-merge."');
  const original = "- Ruling R-AC3-POST-MERGE 2026-11-17 (Example Operator, chat ~05:30Z): AC-3 becomes a post-merge operational step tracked by ISS-14330; it is not met until that cleanup is done after deploy; amends: AC-3";
  const run = content => {
    // The provider's HTTPS calls use the same envelope and directed IDs observed from the deployed adapter.
    const responses = {
      "/documents/ISS-13570": { id: "lead", slug: "ISS-13570", version: { content, version: 16 } },
      "/documents/ISS-14330": { id: "open", slug: "ISS-14330", status: "TODO" },
      "/artifact-links?artifactId=ISS-13570&direction=target&linkType=BLOCKS": [{ linkType: "BLOCKS", sourceId: "lead", targetId: "open" }],
    };
    const preload = `globalThis.fetch = async (url, options) => {
      const parsed = new URL(url);
      const data = (${JSON.stringify(responses)})[parsed.pathname + parsed.search];
      return Response.json({success: Boolean(data),data}, {status: data && options.headers.Authorization === "Bearer test-token" ? 200 : 404});
    };`;
    return spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`,
      fileURLToPath(new URL("./criteria-audit.mjs", import.meta.url)), "--worktree", fixture.root, "--ticket", ticket,
      "--audit", auditFile, "--matrix", matrix, "--body", body, "--rulings", forged], {
      encoding: "utf8", env: { ...process.env, HOME: fixture.home, ...bindProvider(fixture.home), CLOSEDLOOP_API_KEY: "test-token" },
    });
  };
  const unverified = run("");
  assert.equal(unverified.status, 0, unverified.stdout + unverified.stderr);
  const missing = JSON.parse(unverified.stdout);
  assert.equal(missing.ok, false);
  assert.match(missing.problems.join("\n"), /needs a sourced post-merge operator ruling/);
  assert.match(unverified.stderr, /^VIBE_POLICY_ADVISORY .*"code":"CRITERIA_UNVERIFIED".*"recorded":true/m);
  const bodyOnly = run(original);
  assert.equal(JSON.parse(bodyOnly.stdout).ok, false, "criterion 2: the PR body supplies no disclosure");
  writeFileSync(ticket, "## Acceptance criteria\n\n- [ ] AC-3: Clear the sessions after deploy.\n\n- AC-3: not met until cleanup.\n");
  writeFileSync(body, "## Summary\nPrepare session cleanup.\n");
  const accepted = run(original);
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).ok, true);
  assert.doesNotMatch(accepted.stderr, /CRITERIA_UNVERIFIED/);
});
