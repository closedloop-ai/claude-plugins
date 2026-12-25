import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { expectedInputs, expectedInputsSchema, inputDifferences, markedFiles, nameMarkedFiles } from "./main-sync-input-differences.js";
import { digest } from "./main-sync-state.js";

const file = (path: string, text = path) => ({ path, bytes: text.length, sha256: digest(text), mode: "100644" as const });
const owner = (version: string) => ({ path: "node_modules/tool", name: "tool", version, files: 1,
  names: gzipSync(JSON.stringify(["index.js"])).toString("base64"), sha256: digest(version) });
const captured = (producers: Record<string, ReturnType<typeof file>[]>, packages: ReturnType<typeof owner>[] = []) => ({
  files: Object.values(producers).flat(), packages,
  producers: Object.entries(producers).map(([id, files]) => ({ id, files: files.map(row => row.path),
    ...(packages[0] ? { ownerPath: packages[0].path } : {}) })),
});
const label = (id: string) => `${id} (root)`;

it("ISS-16249 AC-5 names each missing, extra and changed producer with its paths", () => {
  const expected = expectedInputs(captured({ gone: [file("gone/a")], same: [file("same/a")],
    changed: [file("changed/a"), file("changed/b"), file("changed/c")] }), { paths: true });
  expect(expectedInputsSchema.parse(expected)).toEqual(expected);
  const actual = [{ id: "same", files: [file("same/a")] }, { id: "added", files: [file("added/a")] },
    { id: "changed", files: [file("changed/d"), file("changed/a", "other"), file("changed/b")] }];
  expect(inputDifferences(expected, actual, label)).toEqual([
    "Missing producer gone (root): missing gone/a.",
    "Changed producer changed (root): missing changed/c; extra changed/d; changed changed/a.",
    "Extra producer added (root): extra added/a.",
  ]);
  expect(inputDifferences(expected, [], label)).toHaveLength(3);
});

it("ISS-16249 AC-5 compares producers without paths, bounds a long list and names an installed package difference", () => {
  const files = Array.from({ length: 7 }, (_, index) => file(`out/${index}`));
  const expected = expectedInputs(captured({ out: files }, [owner("1.0.0")]));
  expect(expected.paths).toBeUndefined();
  expect(inputDifferences(expected, [{ id: "out", files: [...files].reverse(), owner: owner("1.0.0") }], label)).toEqual([]);
  expect(inputDifferences(expected, [{ id: "out", files: files.slice(1), owner: owner("1.0.0") }], label))
    .toEqual(["Changed producer out (root): outputs differ, 6 files here and 7 expected."]);
  expect(inputDifferences(expected, [{ id: "out", files, owner: owner("2.0.0") }], label))
    .toEqual(["Changed producer out (root): installed package differs."]);
  expect(inputDifferences({ producers: [] }, [{ id: "out", files }], label))
    .toEqual(["Extra producer out (root): extra out/0, out/1, out/2, out/3, out/4 and 2 more."]);
});

it("ISS-16249 AC-5 drops a path list over its limit and ignores one it cannot read", () => {
  const large = captured({ out: Array.from({ length: 4000 }, () => file(randomBytes(16).toString("hex"))) });
  expect(expectedInputs(large, { paths: true })).toEqual(expectedInputs(large));
  const expected = expectedInputs(captured({ out: [file("out/a")] }));
  for (const paths of ["AAAA", gzipSync("not json").toString("base64"), gzipSync(Buffer.alloc(8 * 1024 * 1024)).toString("base64")]) {
    expect(inputDifferences({ ...expected, paths }, [], label)).toEqual(["Missing producer out (root)."]);
  }
});

it("ISS-16226 AC-111 marks a differing producer's files in the room a failed command's log leaves", () => {
  const proof = captured({ client: Array.from({ length: 233 }, (_, index) => file(`client/generated/${index}.ts`)), same: [file("same/a")] });
  const expected = expectedInputs(proof);
  const files = proof.files.filter(({ path }) => path.startsWith("client/"));
  const refused = (here: typeof files) => {
    const actual = [{ id: "client", files: here }, { id: "same", files: [file("same/a")] }];
    return `exact-tree-check: ${inputDifferences(expected, actual, label).join(" ")}\n${markedFiles(expected, actual)}\n`;
  };
  const missing = refused(files.slice(1));
  expect(missing.length).toBeLessThan(800);
  expect(nameMarkedFiles(missing, proof)).toContain("232 files here and 233 expected: missing client/generated/0.ts.");
  expect(nameMarkedFiles(refused([...files, file("client/new.ts")]), proof))
    .toContain("234 files here and 233 expected: 1 of the files here matches no captured file.");
  // The provider cut the line, or the request already carried the names: nothing is guessed.
  const cut = `${missing.slice(0, -40)}\u2026 [+40 chars]`;
  expect(nameMarkedFiles(cut, proof)).toBe(cut);
  const actual = [{ id: "client", files: files.slice(1) }];
  expect(markedFiles(expectedInputs(proof, { paths: true }), actual)).toBeUndefined();
  expect(markedFiles(expected, [{ id: "client", files: Array.from({ length: 321 }, (_, index) => file(`${index}`)) }])).toBeUndefined();
});
