import assert from "node:assert/strict";
import test from "node:test";
import { assertionStatements } from "./test-repair-moves.mjs";

test("a quote or bracket inside a regex literal or comment does not swallow the assertions after it", () => {
  for (const pattern of ["/w1's/", "/[/'\"]x/", "/say \\`(/i", "/\\//"]) {
    const source = `expect(text).toMatch(${pattern});\nexpect(second).toBe(2);\n`;
    assert.deepEqual(assertionStatements(source).map(({ line, raw }) => [line, raw]),
      [[1, `expect(text).toMatch(${pattern})`], [2, "expect(second).toBe(2)"]], pattern);
  }
  const commented = "expect(one, // isn't\n  two).toBe(1);\nexpect(three).toBe(3);\n";
  assert.deepEqual(assertionStatements(commented).map(({ line }) => line), [1, 3]);
});

test("a division is not read as a regex, so the string after it still bounds its own statement", () => {
  const source = "expect(total / 2).toBe('a / b');\nexpect(left[0] / right).toBe(1);\n";
  assert.deepEqual(assertionStatements(source).map(({ raw }) => raw),
    ["expect(total / 2).toBe('a / b')", "expect(left[0] / right).toBe(1)"]);
});

test("a changed expectation inside a regex literal is still a different assertion", () => {
  const [before, after] = ["expect(text).toMatch(/w1's/);", "expect(text).toMatch(/w2's/);"].map((source) => assertionStatements(source));
  assert.equal(before.length, 1);
  assert.notEqual(before[0].norm, after[0].norm);
});

test("JSX and a comparison never swallow an assertion that stands on its own line", () => {
  const rest = ["expect(second).toBe(2)", "expect(third).toBe(3)"];
  for (const first of ['expect(text(<b>a</b>)).toBe("x/y")', 'expect(text(<Foo />)).toBe("x/y")', 'expect(text(<b>/x</b>)).toBe("x/y")',
    "expect(a < /x/.exec(b).index).toBe('x/y')", 'expect(text(<a>https://example.com</a>)).toBe("x/y")',
    'expect(text(<b>see // below</b>)).toBe("x/y")', 'expect(text(<b>/*</b>)).toBe("x/y")']) {
    const source = `${[first, ...rest].join(";\n")};\n`;
    assert.deepEqual(assertionStatements(source).map(({ line, raw }) => [line, raw]),
      [first, ...rest].map((raw, index) => [index + 1, raw]), first);
  }
});
