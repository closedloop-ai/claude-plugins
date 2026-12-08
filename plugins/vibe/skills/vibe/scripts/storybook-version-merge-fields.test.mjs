import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { entry, history, HISTORY, stagedMerge, VERSION_FILE } from "./storybook-version-merge-test-fixture.mjs";

// ISS-13826: the version file is merged three ways; only its version field is chosen by the script.
const pkg = (version, { description = "Component library", dependencies } = {}) => `${JSON.stringify({ name: "storybook", description,
  version, private: true, ...(dependencies ? { dependencies } : {}) }, null, 2)}\n`;
const BASE = { [VERSION_FILE]: pkg("20.0.0"), [HISTORY]: history(entry("20.0.0", "base")) };

test("ISS-13826 a branch that adds a dependency keeps it when main bumps the version", (t) => {
  const merge = stagedMerge(t, "vibe-storybook-version-merge-dependency-", {
    base: BASE,
    session: { [VERSION_FILE]: pkg("20.1.0", { dependencies: { "chart-kit": "^2.0.0" } }),
      [HISTORY]: history(entry("20.1.0", "session"), entry("20.0.0", "base")) },
    main: { [VERSION_FILE]: pkg("21.0.0", { description: "The product's component library" }),
      [HISTORY]: history(entry("21.0.0", "main"), entry("20.0.0", "base")) },
  });
  assert.ok(merge.run(["diff", "--name-only", "--diff-filter=U"]).split("\n").includes(VERSION_FILE), "the version file conflicts");
  const result = merge.result();
  assert.equal(result.status, 0, JSON.stringify(result.json) + result.stderr);
  const merged = JSON.parse(readFileSync(path.join(merge.checkout, VERSION_FILE), "utf8"));
  assert.equal(merged.version, "21.1.0", "only the version field is chosen by the script");
  assert.deepEqual(merged.dependencies, { "chart-kit": "^2.0.0" }, "the branch's added dependency survives");
  assert.equal(merged.description, "The product's component library", "main's own change survives");
  assert.equal(merge.run(["diff", "--name-only", "--diff-filter=U"]), "", "the release files are resolved and staged");
});

test("ISS-13826 a real conflict in another field of the version file is refused with a named reason", (t) => {
  const merge = stagedMerge(t, "vibe-storybook-version-merge-field-conflict-", {
    base: BASE,
    session: { [VERSION_FILE]: pkg("20.1.0").replace('"private": true', '"private": false'),
      [HISTORY]: history(entry("20.1.0", "session"), entry("20.0.0", "base")) },
    main: { [VERSION_FILE]: pkg("21.0.0").replace('"name": "storybook"', '"name": "storybook-app"').replace('"private": true', '"private": "yes"'),
      [HISTORY]: history(entry("21.0.0", "main"), entry("20.0.0", "base")) },
  });
  const before = readFileSync(path.join(merge.checkout, VERSION_FILE), "utf8");
  const result = merge.result();
  assert.equal(result.status, 2, JSON.stringify(result.json));
  assert.match(result.json.reason, new RegExp(`${VERSION_FILE.replace(/[.]/g, "\\.")}: the session and main both changed the same lines besides "version"`));
  assert.equal(readFileSync(path.join(merge.checkout, VERSION_FILE), "utf8"), before, "the conflicted file is left for the writer, not overwritten");
});

test("ISS-13826 a branch's other Version History edits survive beside its renumbered entry", (t) => {
  const footer = (note) => `${history(entry("20.0.0", "base"))}// ${note}\n`;
  const merge = stagedMerge(t, "vibe-storybook-version-merge-history-edit-", {
    base: { [VERSION_FILE]: pkg("20.0.0"), [HISTORY]: footer("Older releases are archived.") },
    session: { [VERSION_FILE]: pkg("20.1.0"),
      [HISTORY]: `${history(entry("20.1.0", "session"), entry("20.0.0", "base"))}// Older releases are archived in docs.\n` },
    main: { [VERSION_FILE]: pkg("21.0.0"), [HISTORY]: footer("Older releases are archived.").replace("const RELEASES = [\n", `const RELEASES = [\n${entry("21.0.0", "main")}`) },
  });
  const result = merge.result();
  assert.equal(result.status, 0, JSON.stringify(result.json) + result.stderr);
  const merged = readFileSync(path.join(merge.checkout, HISTORY), "utf8");
  assert.match(merged, /version: "21\.1\.0",\n {4}summary: "session"/, "the branch's entry survives, renumbered");
  assert.match(merged, /version: "21\.0\.0",\n {4}summary: "main"/, "main's entry survives");
  assert.match(merged, /archived in docs\./, "the branch's other edit survives");
});
