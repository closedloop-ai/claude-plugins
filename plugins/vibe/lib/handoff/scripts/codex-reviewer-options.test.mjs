import assert from "node:assert/strict";
import test from "node:test";
import { runManagedReviewer } from "./codex-review-runtime.mjs";
import { resolveReviewRole, REVIEW_ROLES } from "./review-receipts.mjs";
import { reviewFixture } from "./codex-reviewer-test-support.mjs";

const turnStart = (calls) => calls.find(([name]) => name === "turn/start")[1];

test("the reviewer runs at high effort by default and at the effort the caller asks for, xhigh included", async (t) => {
  const standard = reviewFixture(t, { helper: "effort-default" });
  await runManagedReviewer(standard.input, async () => standard.client);
  assert.equal(turnStart(standard.calls).effort, "high");
  const raised = reviewFixture(t, { helper: "effort-xhigh" });
  await runManagedReviewer({ ...raised.input, effort: "xhigh" }, async () => raised.client);
  assert.equal(turnStart(raised.calls).effort, "xhigh");
});

test("an unknown reviewer effort is refused before any client opens, naming the accepted values", async (t) => {
  const { input } = reviewFixture(t, { helper: "effort-bad" });
  await assert.rejects(runManagedReviewer({ ...input, effort: "extreme" }, async () => { throw new Error("opened client"); }),
    /Unknown reviewer effort: extreme\. Use one of minimal, low, medium, high, xhigh/);
});

test("plain review roles resolve to their agents and an ambiguous or unknown role names the accepted values", () => {
  for (const name of REVIEW_ROLES) assert.equal(resolveReviewRole(name), name);
  assert.equal(resolveReviewRole("visual-qa-critic"), "visual-qa-critic");
  assert.equal(resolveReviewRole("verifier"), "vibe-verify-worker");
  assert.equal(resolveReviewRole("verify-worker"), "vibe-verify-worker");
  assert.equal(resolveReviewRole("adversarial-reviewer"), "vibe-adversarial-reviewer");
  assert.equal(resolveReviewRole("guardrails"), "vibe-guardrails-reviewer");
  assert.equal(resolveReviewRole("storybook"), "vibe-storybook-decomposer");
  assert.throws(() => resolveReviewRole("reviewer"), (error) => error.message.includes("reviewer is ambiguous")
    && REVIEW_ROLES.every((name) => error.message.includes(name)) && error.message.includes("verifier"));
  assert.throws(() => resolveReviewRole("writer"), /Unknown review role: writer\. Use one of visual-qa-critic, /);
});

test("a reviewer started with a plain role records and runs its agent", async (t) => {
  const { input, client, readHelper } = reviewFixture(t, { helper: "plain-role" });
  await runManagedReviewer({ ...input, role: "adversarial" }, async () => client);
  assert.equal(readHelper().role, "vibe-adversarial-reviewer");
});
