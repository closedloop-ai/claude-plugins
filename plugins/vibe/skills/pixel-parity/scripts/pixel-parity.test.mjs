import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { decodePng, encodePng } from "../../handoff/scripts/png-diff.mjs";

const CLI = fileURLToPath(new URL("./pixel-parity.mjs", import.meta.url));

function fixture(t, width = 1200) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pixel-parity-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, "out");
  const png = ({ columns = width, change = -1 } = {}) => {
    const data = Buffer.alloc(columns * 4);
    if (change >= 0) data[change * 4] = 1;
    return encodePng({ width: columns, height: 1, data });
  };
  const write = (name, data) => writeFileSync(path.join(root, name), data);
  const read = name => readFileSync(path.join(out, name), "utf8");
  const run = (mode = "compare") => spawnSync(process.execPath, [CLI, mode, "targets.json", out], { cwd: root, encoding: "utf8" });
  write("targets.json", JSON.stringify([{ id: "list-menu", before: "before.png", after: "after.png" }]));
  write("before.png", png());
  write("after.png", png());
  return { out, png, write, read, run };
}

test("proving two unchanged captures writes exact hashes and needs no viewing images", t => {
  const f = fixture(t);
  const run = f.run("prove");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "PROVE PASS 1/1 targets identical\n");
  assert.match(f.read("verdicts.txt"), /^MATCH list-menu 0 pixels$/m);
  assert.ok(!existsSync(path.join(f.out, "images")));
  const [target] = JSON.parse(f.read("results.json")).targets;
  assert.deepEqual(target.before, target.after);
  assert.match(target.before.pixels, /^[a-f0-9]{64}$/);
});

test("full-sized differences remain exact and only their viewing strip is downscaled", t => {
  const f = fixture(t);
  f.write("after.png", f.png({ columns: 1201, change: 0 }));
  assert.equal(f.run().status, 1);
  const [result] = JSON.parse(f.read("results.json")).targets;
  assert.equal(result.differing, 2, "one changed pixel and one extra transparent pixel");
  assert.equal(decodePng(readFileSync(path.join(f.out, result.images.diff))).width, 1201);
  assert.ok(decodePng(readFileSync(path.join(f.out, result.images.crop))).width <= 800);
  for (const image of [result.images.before, result.images.after, result.images.diff]) {
    assert.ok(f.read("report.html").includes(image));
  }
  const before = statSync(path.join(f.out, result.images.diff)).mtimeMs;
  assert.equal(f.run().status, 1);
  assert.equal(statSync(path.join(f.out, result.images.diff)).mtimeMs, before, "unchanged input bytes reuse the comparison");
  f.write("after.png", f.png());
  assert.equal(f.run().status, 0);
  assert.ok(!f.read("report.html").includes(result.images.diff));
});

test("an explicit missing or invalid capture cannot prove determinism", t => {
  const f = fixture(t);
  f.write("targets.json", JSON.stringify([{ id: "target", before: "before.png", after: "absent.png" }]));
  assert.equal(f.run("prove").status, 1);
  assert.match(f.read("verdicts.txt"), /ERROR target after capture ENOENT/);
  f.write("before.png", "bad capture");
  f.write("absent.png", "bad capture");
  assert.equal(f.run("prove").status, 1);
  assert.match(f.read("verdicts.txt"), /ERROR target not a PNG file/);
  f.write("targets.json", "[]");
  assert.equal(f.run().status, 2);
});
