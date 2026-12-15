import assert from "node:assert/strict";

/** Check both the human warning and the machine alert that confirms its private record was written. */
export function assertPolicyAdvisory(stderr, code, found, route) {
  const warning = stderr.split("\n").find((line) =>
    line.startsWith(`Warning [${code}]:`) && found.test(line) && route.test(line));
  assert.ok(warning, stderr);
  const events = stderr.split("\n").filter((line) => line.startsWith("VIBE_POLICY_ADVISORY "))
    .map((line) => JSON.parse(line.slice("VIBE_POLICY_ADVISORY ".length)));
  const event = events.find((event) => event.code === code && found.test(event.found) && route.test(event.suggest));
  assert.equal(event?.recorded, true, stderr);
  return event;
}

/** Capture advisories from synchronous module calls without altering their normal recording path. */
export function capturePolicyStderr(t) {
  let stderr = "";
  t.mock.method(process.stderr, "write", (value) => { stderr += String(value); return true; });
  return () => stderr;
}
