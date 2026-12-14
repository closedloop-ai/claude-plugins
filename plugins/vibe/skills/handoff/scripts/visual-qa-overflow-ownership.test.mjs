import assert from "node:assert/strict";
import test from "node:test";
import { inspectVisualQaOverflow } from "../../../lib/vibe/scripts/viewport-overflow.mjs";
import { Box, withDom } from "./visual-qa-overflow-test-fixture.mjs";

// A 390px rail that scrolls to 900px. Every wrapper keeps the rail's width, so only the box three levels down widens it.
const railPage = (boxRight) => (body) => {
  const rail = new Box("div", { id: "rail", parent: body, style: { overflowX: "auto", position: "relative" }, rect: [0, 30, 390, 130], client: [390, 100], scroll: [900, 100] });
  const outer = new Box("div", { id: "outer", parent: rail, rect: [0, 30, 390, 130] });
  const inner = new Box("div", { id: "inner", parent: outer, rect: [0, 30, 390, 130] });
  new Box("div", { id: "wide", parent: inner, rect: [0, 40, boxRight, 70] });
};

const rail = (boxRight, options) => withDom(railPage(boxRight), () => inspectVisualQaOverflow(options)).entries.find((entry) => entry.path === "#rail");

test("ISS-14883 AC-7 AC-8 a widening box three levels below a designed scroller does not block; under an unmarked container it still blocks", () => {
  const designed = rail(900, { horizontalScrollers: ["#rail"] });
  assert.deepEqual([designed.horizontal, designed.scrollWidth, designed.clientWidth, designed.protruding.x.path], [true, 900, 390, "#wide"],
    "the rail overflows and the probe names the deep box as its furthest");
  assert.equal(designed.blocking, false, "width a descendant three levels down supplies is owned by the designed scroller");
  const unmarked = rail(900, {});
  assert.deepEqual([unmarked.protruding.x.path, unmarked.blocking], ["#wide", true], "the same box under an unmarked container still blocks");
  const short = rail(600, { horizontalScrollers: ["#rail"] });
  assert.equal(short.blocking, true, "a designed scroller still blocks when no descendant reaches its scroll width");
});

// The same rail holding an in-flow box and an absolute span that escaped a nested clip, in either DOM order.
const tiePage = (inFlowRight, escapedRight, escapedFirst) => (body) => {
  const rail = new Box("div", { id: "rail", parent: body, style: { overflowX: "auto", position: "relative" }, rect: [0, 30, 390, 130], client: [390, 100], scroll: [900, 100] });
  const inFlow = () => new Box("div", { id: "wide", parent: new Box("div", { id: "outer", parent: rail, rect: [0, 30, 390, 130] }), rect: [0, 40, inFlowRight, 70] });
  const escaped = () => new Box("span", { id: "escaped", parent: new Box("div", { id: "clip", parent: rail, style: { overflowX: "hidden" }, rect: [0, 30, 390, 130] }),
    style: { position: "absolute" }, rect: [0, 80, escapedRight, 100] });
  for (const add of escapedFirst ? [escaped, inFlow] : [inFlow, escaped]) add();
};
const tied = (inFlowRight, escapedRight, escapedFirst) =>
  withDom(tiePage(inFlowRight, escapedRight, escapedFirst), () => inspectVisualQaOverflow({ horizontalScrollers: ["#rail"] })).entries.find((entry) => entry.path === "#rail");

test("ISS-14883 AC-7 ownership does not depend on DOM order: an escaped box that ties an in-flow box is owned, one past it still blocks", () => {
  for (const escapedFirst of [false, true]) {
    const order = escapedFirst ? "escaped box first" : "in-flow box first";
    assert.equal(tied(900, 900, escapedFirst).blocking, false, `${order}: an escaped box that ties the in-flow box adds no width the scroller does not own`);
    assert.equal(tied(899.5, 901.2, escapedFirst).blocking, true, `${order}: an escaped box more than 1px past the in-flow box still blocks`);
    assert.equal(tied(600, 900, escapedFirst).blocking, true, `${order}: an escaped box alone supplying the width still blocks`);
  }
});
