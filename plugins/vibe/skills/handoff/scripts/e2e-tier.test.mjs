import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { combinedE2eSlotCommand, containerizedE2eIdentityProblem, NO_DISPLAYLESS_ELECTRON, selectE2eTier, specExecutionLimitation, tierEvidenceProblems } from "./e2e-tier.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";

// Tracker checks run only with a tracker bound, so these run bound to the provider this repository ships (spawned scripts inherit it).
bindProviderInProcess(after);

const container = {
  dockerPresent: true,
  dockerReachable: true,
  memoryGiB: 24,
  diskGiB: 80,
  minimumMemoryGiB: 20,
  minimumDiskGiB: 64,
  command: "pnpm prepush --all --probe",
};

test("tier selection prefers capable containers, then native, then a configured remote", () => {
  const base = { container, native: { available: true, forbidden: false }, remote: { available: true } };
  assert.equal(selectE2eTier(base).tier, "A");
  assert.equal(selectE2eTier({ ...base, container: { ...container, memoryGiB: 12 } }).tier, "B");
  assert.equal(selectE2eTier({ ...base, container: { ...container, dockerReachable: false }, native: { available: true, forbidden: true } }).tier, "C");
  assert.equal(selectE2eTier({ ...base, container: { ...container, dockerPresent: false }, native: { available: true, forbidden: true }, remote: { available: false } }).tier, null);
});

test("ISS-14193 container preflight names the empty identity and both E2E lanes share one slot hold", () => {
  const recipe = { identityKey: "SEED_SANDBOX_CLERK_ORG_ID" };
  assert.match(containerizedE2eIdentityProblem({}, recipe) ?? "", /SEED_SANDBOX_CLERK_ORG_ID.*login shell.*run-containerized\.sh/);
  assert.equal(containerizedE2eIdentityProblem({ SEED_SANDBOX_CLERK_ORG_ID: "org_1" }, recipe), null);
  const head = "a".repeat(40);
  const command = combinedE2eSlotCommand({ slotCommand: "~/vibe-remote/e2e-slot.sh", head,
    nativeDesktop: true, owner: "ISS-14193", webCommand: "pnpm test:e2e", desktopCommand: "pnpm test:desktop-e2e" });
  assert.equal(command.match(/e2e-slot\.sh/g)?.length, 1);
  assert.match(command, new RegExp(`--head ${head} --native-desktop ISS-14193`));
  assert.match(command, /pnpm test:e2e/);
  assert.match(command, /pnpm test:desktop-e2e/);
  assert.match(command, /web_status/);
});

test("ISS-14193 and ISS-14216 worker contracts keep the supported E2E path, and the frozen render runs as the gate step", () => {
  const verify = readFileSync(new URL("../../../../vibe-closedloop-provider/skills/closedloop-provider/references/agents/vibe-verify-worker.md", import.meta.url), "utf8");
  const generic = readFileSync(new URL("../../../agents/vibe-verify-worker.md", import.meta.url), "utf8");
  const handoff = readFileSync(new URL("../SKILL.md", import.meta.url), "utf8");
  const fleet = readFileSync(new URL("../../fleet-orchestrator/SKILL.md", import.meta.url), "utf8");
  for (const text of [verify, fleet]) {
    assert.match(text, /zsh -lic 'e2e\/run-containerized\.sh \.\.\.'/);
    assert.doesNotMatch(text, /dagger call e-2-e/);
  }
  assert.equal(/head flag, SHA, optional\s+native Desktop flag, owner, command/.test(verify), true, "slot argument order is explicit");
  assert.equal(/one wrapper hold[\s\S]*attempt both lanes/.test(verify), true, "both E2E lanes stay under one hold");
  assert.equal(/control bridge is read only/.test(verify), true, "control bridge limit is explicit");
  assert.equal(/no supported Desktop write capture\s+against\s+the seeded vibe stack/.test(verify), true, "write capture absence is explicit");
  // ISS-14395: the frozen render is handoff's gate step, run outside any heavy slot (its builds take the lock themselves).
  for (const text of [generic, handoff, fleet]) assert.match(text, /frozen-render-gate\.mjs/);
  for (const text of [generic, handoff, fleet]) assert.doesNotMatch(text, /--shipped-plugin-script handoff\/scripts\/frozen-render\.mjs/);
});

test("the evidence records the probe, selected tier and honest no-tier or native visual gaps", () => {
  const base = { container, native: { available: true, forbidden: false }, remote: { available: true }, selectedTier: "A" };
  assert.deepEqual(tierEvidenceProblems(base, ["e2e/sessions.spec.ts"]), []);
  const native = { ...base, container: { ...container, dockerReachable: false }, selectedTier: "B",
    native: { available: true, forbidden: false, headless: true, localStack: true, retries: 0, quarantineExcluded: true, sandboxIdentityNotRequired: "fixture" } };
  assert.match(tierEvidenceProblems(native, ["e2e/visual-regression.spec.ts"]).join(), /visual-regression.*covered by CI/);
  assert.deepEqual(tierEvidenceProblems({ ...native, notRunLocally: ["e2e/visual-regression.spec.ts"], ciCoverage: ["visual regression"] }, ["e2e/visual-regression.spec.ts"]), []);
  assert.deepEqual(tierEvidenceProblems({ ...base, container: { ...container, dockerPresent: false }, native: { available: true, forbidden: true, forbiddenSource: "git config vibe.noNativeE2e" }, remote: { available: false }, selectedTier: null, unavailableSpecs: ["e2e/sessions.spec.ts"], ciCoverage: ["Browser E2E"] }, ["e2e/sessions.spec.ts"]), []);
});

test("container runtime readiness and spec execution prerequisites are separate", () => {
  const commit = "f".repeat(40);
  const capability = { selectedTier: "A", probedCommit: commit,
    container: { ...container, runnable: false, notRunnableReason: "CLERK_SECRET_KEY and NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY absent",
      secretsSet: { CLERK_SECRET_KEY: false, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: false, DEVOPS_CLOSEDLOOP_APP_PWD: true } },
    desktopHarness: { available: false, reason: NO_DISPLAYLESS_ELECTRON, probe: "macOS has no Linux Xvfb/dbus/keyring harness" },
    native: { available: false }, remote: { available: false } };
  assert.equal(selectE2eTier(capability).tier, "A");
  assert.deepEqual(specExecutionLimitation(capability, "e2e/org-issues-list.spec.ts", commit),
    { tier: "A", kind: "missing-prerequisites", missingPrerequisites: ["CLERK_SECRET_KEY", "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY"] });
  assert.deepEqual(specExecutionLimitation(capability, "apps/desktop/test/e2e/issues-list.spec.ts", commit),
    { tier: "A", kind: "displayless", displaylessLimitation: NO_DISPLAYLESS_ELECTRON });
  assert.equal(specExecutionLimitation({ ...capability, probedCommit: "a".repeat(40) }, "e2e/org-issues-list.spec.ts", commit), null);
  assert.equal(specExecutionLimitation({ ...capability, container: { ...capability.container, runnable: true } }, "e2e/org-issues-list.spec.ts", commit), null);
});

test("ISS-13846 AC-3 remote tier carries only an exact-head Desktop displayless limitation", t => {
  const commit = "5afa61faa88a057e2f67df4da923a7be6e46adf5";
  const desktop = "apps/desktop/test/e2e/shared-paged-source-documents.spec.ts";
  const capability = { selectedTier: "C", probedCommit: commit,
    container: { ...container, dockerReachable: false }, native: { available: false },
    remote: { available: true, command: `~/vibe-remote/e2e-slot.sh --head ${commit} proof-owner <command...>`,
      runnerWorktree: "/selected/iss-13699", probeOwner: "proof-owner", source: "SSH exact-head probe passed",
      desktopHarness: { available: false, reason: NO_DISPLAYLESS_ELECTRON, probe: "remote selected-tier displayless probe failed", probedCommit: commit } },
    desktopHarness: { available: false, reason: NO_DISPLAYLESS_ELECTRON,
      probe: "darwin; dbus-run-session=false, xvfb-run=false, gnome-keyring-daemon=false" },
    unavailableSpecs: [desktop], ciCoverage: ["desktop-e2e-validation.yml:desktop-e2e/validated"] };
  const dir = mkdtempSync(path.join(tmpdir(), "remote-desktop-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receipt = { kind: "selected-runner-desktop-probe/v1", head: commit, selectedTier: "C",
    runnerCommand: capability.remote.command,
    probe: { command: `zsh -lic '~/vibe-remote/e2e-slot.sh --head ${commit} --native-desktop owner probe'`,
      exitCode: 0, output: NO_DISPLAYLESS_ELECTRON },
    desktopHarness: { available: false, reason: NO_DISPLAYLESS_ELECTRON,
      probe: capability.remote.desktopHarness.probe, probedCommit: commit } };
  const bytes = JSON.stringify(receipt);
  writeFileSync(path.join(dir, "probe.json"), bytes);
  capability.remote.desktopHarness.receipt = { path: "probe.json", sha256: createHash("sha256").update(bytes).digest("hex") };
  capability.remote.runnerHost = "selected-second-laptop";
  // The runner is fully specified, so only the receipt could carry the claim; a probe that cannot run refuses it.
  assert.equal(specExecutionLimitation(capability, desktop, commit,
    () => ({ exitCode: 255, output: "ssh: connect to host selected-second-laptop port 22: Connection refused" })), null,
    "a caller-authored self-hashed receipt without selected-runner execution provenance is not authority");
  const calls = [];
  const unavailable = { kind: "selected-runner-desktop-capability/v2", head: commit,
    worktree: capability.remote.runnerWorktree, platform: "darwin", linuxHarness: false };
  const liveProbe = request => { calls.push(request); return request.nativeDesktop
    ? { exitCode: 2, output: "Usage: e2e-slot.sh [--head <sha>] <owner-label> <command...>" }
    : { exitCode: 0, output: JSON.stringify(unavailable) }; };
  assert.equal(specExecutionLimitation(capability, desktop, commit,
    () => ({ exitCode: 0, output: JSON.stringify(unavailable) })), null,
  "review DT-35: a successfully executed native slot command is a supported route even if source-token text claims otherwise");
  assert.deepEqual(specExecutionLimitation(capability, desktop, commit, liveProbe),
    { tier: "C", kind: "displayless", displaylessLimitation: NO_DISPLAYLESS_ELECTRON });
  assert.deepEqual(calls.map(({ command, ...rest }) => rest), [true, false].map(nativeDesktop => ({ host: "selected-second-laptop",
    head: commit, worktree: "/selected/iss-13699", owner: "proof-owner",
    selectedTier: "C", runnerCommand: capability.remote.command, nativeDesktop })));
  for (const token of ["/selected/iss-13699", `--head ${commit}`, "--native-desktop proof-owner", "node -e"])
    assert.ok(calls[0].command.includes(token), token);
  assert.ok(!calls[1].command.includes("--native-desktop"));
  assert.deepEqual(tierEvidenceProblems(capability, [desktop], liveProbe), []);
  const beforeExample = calls.length;
  const example = { ...capability, remote: { ...capability.remote, command: `printf '%s' '${capability.remote.command}'` } };
  assert.equal(specExecutionLimitation(example, desktop, commit, liveProbe), null);
  assert.equal(calls.length, beforeExample, "a quoted command example cannot select the remote probe");
  const wrongHeadReceipt = { ...receipt, probe: { ...receipt.probe,
    command: `zsh -lic '~/vibe-remote/e2e-slot.sh --head ${commit}bad --native-desktop owner probe'` } };
  const wrongHeadBytes = JSON.stringify(wrongHeadReceipt);
  writeFileSync(path.join(dir, "wrong-head.json"), wrongHeadBytes);
  const wrongHead = structuredClone(capability);
  wrongHead.remote.desktopHarness.receipt = { path: "wrong-head.json", sha256: createHash("sha256").update(wrongHeadBytes).digest("hex") };
  assert.deepEqual(specExecutionLimitation(wrongHead, desktop, commit, liveProbe),
    { tier: "C", kind: "displayless", displaylessLimitation: NO_DISPLAYLESS_ELECTRON },
    "an old caller receipt is irrelevant after a live selected-runner re-probe");
  for (const changed of [
    { ...capability, probedCommit: "a".repeat(40) },
    { ...capability, remote: { ...capability.remote, desktopHarness: { ...capability.remote.desktopHarness, probe: "" } } },
    { ...capability, remote: { available: false, command: capability.remote.command } },
    { ...capability, remote: { ...capability.remote, desktopHarness: { ...capability.remote.desktopHarness, available: true, probe: "e2e-slot.sh --native-desktop passed 302 tests" } } },
    { ...capability, remote: { ...capability.remote, desktopHarness: { ...capability.remote.desktopHarness, probedCommit: "a".repeat(40) } } },
    { ...capability, remote: { ...capability.remote, desktopHarness: undefined } },
  ]) assert.equal(specExecutionLimitation(changed, desktop, commit, liveProbe), null);
  assert.equal(specExecutionLimitation(capability, desktop, commit, () => ({ exitCode: 0,
    output: JSON.stringify({ ...unavailable, nativeSlot: true, offscreenPreflight: true, supported: true,
      reason: null }) })), null,
  "a selected runner with a supported displayless route cannot carry Desktop as not-run");
  assert.equal(specExecutionLimitation(capability, desktop, commit, () => ({ exitCode: 0,
    output: `${NO_DISPLAYLESS_ELECTRON}\n302 desktop tests passed through the supported displayless route` })), null,
  "a stale no-harness line cannot mask a later successful displayless run");
  assert.equal(specExecutionLimitation(capability, "e2e/documents-summary-scope.spec.ts", commit, liveProbe), null);
});

test("ISS-13846 review DT-20 self-declared remote probe text cannot authorize a tier-C carry", () => {
  const commit = "5afa61faa88a057e2f67df4da923a7be6e46adf5";
  const capability = { selectedTier: "C", probedCommit: commit,
    container: { ...container, dockerReachable: false }, native: { available: false },
    remote: { available: true, command: `~/vibe-remote/e2e-slot.sh --head ${commit} owner command`,
      source: "someone says SSH passed", desktopHarness: { available: false,
        reason: NO_DISPLAYLESS_ELECTRON, probe: "someone says no harness", probedCommit: commit } } };
  assert.equal(specExecutionLimitation(capability, "apps/desktop/test/e2e/shared-paged-source-documents.spec.ts", commit), null);
});

test("ISS-13846 review DT-31 production SSH probe uses the selected worktree and real slot interface", t => {
  const commit = "5afa61faa88a057e2f67df4da923a7be6e46adf5";
  const root = mkdtempSync(path.join(tmpdir(), "selected-slot-interface-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const capture = path.join(root, "ssh-args.txt");
  const ssh = path.join(bin, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${capture}'\ncase "$*" in\n  *"/selected/iss-13699"*"--head ${commit} --native-desktop iss-13846-probe"*"node -e"*) echo 'Usage: e2e-slot.sh [--head <sha>] <owner-label> <command...>' >&2; exit 2;;\n  *"/selected/iss-13699"*"--head ${commit} iss-13846-probe"*"node -e"*) echo '{"kind":"selected-runner-desktop-capability/v2","head":"${commit}","worktree":"/selected/iss-13699","platform":"darwin","linuxHarness":false}'; exit 0;;\n  *) exit 1;;\nesac\n`);
  chmodSync(ssh, 0o700);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  const capability = { selectedTier: "C", probedCommit: commit,
    container: { ...container, dockerReachable: false }, native: { available: false },
    remote: { available: true, runnerHost: "selected-second-laptop", runnerWorktree: "/selected/iss-13699",
      probeOwner: "iss-13846-probe", command: `~/vibe-remote/e2e-slot.sh --head ${commit} iss-13846-probe <command...>`,
      source: "selected runner route", desktopHarness: { available: false,
        reason: NO_DISPLAYLESS_ELECTRON, probe: "selected Desktop route unavailable", probedCommit: commit } } };
  assert.deepEqual(specExecutionLimitation(capability,
    "apps/desktop/test/e2e/shared-paged-source-documents.spec.ts", commit),
  { tier: "C", kind: "displayless", displaylessLimitation: NO_DISPLAYLESS_ELECTRON });
  const invoked = readFileSync(capture, "utf8");
  for (const token of ["/selected/iss-13699", `--head ${commit}`, "--native-desktop", "iss-13846-probe", "node"])
    assert.ok(invoked.includes(token), token);
  for (const altered of [
    { ...capability, remote: { ...capability.remote, runnerWorktree: "/selected/wrong" } },
    { ...capability, remote: { ...capability.remote, probeOwner: "" } },
    { ...capability, remote: { ...capability.remote,
      desktopHarness: { ...capability.remote.desktopHarness, probedCommit: "a".repeat(40) } } },
  ]) assert.equal(specExecutionLimitation(altered,
    "apps/desktop/test/e2e/shared-paged-source-documents.spec.ts", commit), null);
});

test("ISS-13846 review F1 a probed commit that is not a full SHA never reaches the remote shell", () => {
  const desktop = "apps/desktop/test/e2e/shared-paged-source-documents.spec.ts";
  const record = commit => ({ selectedTier: "C", probedCommit: commit,
    container: { ...container, dockerReachable: false }, native: { available: false },
    remote: { available: true, command: `~/vibe-remote/e2e-slot.sh --head ${commit} proof-owner <command...>`,
      runnerHost: "selected-second-laptop", runnerWorktree: "/selected/iss-13699", probeOwner: "proof-owner",
      source: "SSH exact-head probe passed",
      desktopHarness: { available: false, reason: NO_DISPLAYLESS_ELECTRON, probe: "remote selected-tier displayless probe failed", probedCommit: commit } },
    unavailableSpecs: [desktop], ciCoverage: ["desktop-e2e-validation.yml:desktop-e2e/validated"] });
  const calls = [];
  const probe = commit => request => { calls.push(request.command); return request.nativeDesktop
    ? { exitCode: 2, output: "Usage: e2e-slot.sh [--head <sha>] <owner-label> <command...>" }
    : { exitCode: 0, output: JSON.stringify({ kind: "selected-runner-desktop-capability/v2", head: commit,
      worktree: "/selected/iss-13699", platform: "darwin", linuxHarness: false }) }; };
  const valid = "5afa61faa88a057e2f67df4da923a7be6e46adf5";
  assert.deepEqual(specExecutionLimitation(record(valid), desktop, valid, probe(valid)),
    { tier: "C", kind: "displayless", displaylessLimitation: NO_DISPLAYLESS_ELECTRON }, "positive control");
  calls.length = 0;
  const injected = "x;echo-INJECTED;#";
  assert.equal(specExecutionLimitation(record(injected), desktop, injected, probe(injected)), null);
  assert.deepEqual(tierEvidenceProblems(record(injected), [desktop], probe(injected)).length > 0, true);
  assert.deepEqual(calls, [], "no remote command is built from a non-SHA commit");
});

test("ISS-13846 review A3 the generic slot report cannot carry a runner with a harness or another head", () => {
  const commit = "5afa61faa88a057e2f67df4da923a7be6e46adf5";
  const desktop = "apps/desktop/test/e2e/shared-paged-source-documents.spec.ts";
  const capability = { selectedTier: "C", probedCommit: commit,
    container: { ...container, dockerReachable: false }, native: { available: false },
    remote: { available: true, command: `~/vibe-remote/e2e-slot.sh --head ${commit} proof-owner <command...>`,
      runnerHost: "selected-second-laptop", runnerWorktree: "/selected/iss-13699", probeOwner: "proof-owner",
      source: "SSH exact-head probe passed",
      desktopHarness: { available: false, reason: NO_DISPLAYLESS_ELECTRON, probe: "remote selected-tier displayless probe failed", probedCommit: commit } },
    unavailableSpecs: [desktop], ciCoverage: ["desktop-e2e-validation.yml:desktop-e2e/validated"] };
  const report = { kind: "selected-runner-desktop-capability/v2", head: commit,
    worktree: "/selected/iss-13699", platform: "darwin", linuxHarness: false };
  const probe = generic => request => request.nativeDesktop
    ? { exitCode: 2, output: "Usage: e2e-slot.sh [--head <sha>] <owner-label> <command...>" }
    : { exitCode: 0, output: JSON.stringify(generic) };
  assert.deepEqual(specExecutionLimitation(capability, desktop, commit, probe(report)),
    { tier: "C", kind: "displayless", displaylessLimitation: NO_DISPLAYLESS_ELECTRON }, "positive control");
  for (const [changed, why] of [
    [{ ...report, platform: "linux", linuxHarness: true }, "a Linux runner with the displayless harness"],
    [{ ...report, head: "b".repeat(40) }, "a report from another head"],
    [{ ...report, worktree: "/selected/other" }, "a report from another worktree"],
  ]) assert.equal(specExecutionLimitation(capability, desktop, commit, probe(changed)), null, why);
});
