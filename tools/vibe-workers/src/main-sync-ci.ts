import { defaultBranchName } from "../../../plugins/vibe/lib/vibe/scripts/fetched-default.mjs";
import { git } from "../../../plugins/vibe/lib/vibe/scripts/session-record.mjs";
import { capturedJson } from "../../../plugins/vibe/lib/vibe/scripts/captured-json.mjs";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { z } from "zod";
import { ciEvidenceSchema, commitSchema, MainSyncError } from "./main-sync-contracts.js";
import { checkedSourceFromJobLog, ciStepSchema, type CiStep } from "./main-sync-ci-logs.js";
import { digest, type syncContext } from "./main-sync-state.js";
import { mainSyncRecipe } from "./main-sync-recipe.js";
import { githubRepository } from "../../../plugins/vibe/lib/vibe/scripts/github-remote.mjs";
export { workflowLaneDefinitions } from "./workflow-lane-definitions.js";

// Exact reviewed Run Electron e2e body at loaded-main 02a7ae03, e5fc4f7 and 51f4d122ba, including both verdict guards.
const REVIEWED_ELECTRON_RUN_SHA256 = "d42acd228f3da95e0d05b419b0c8f38f36c2233fbf49c3113de6aae1e4697912";
// The desktop-e2e checkout ref at loaded-main 51f4d122ba: a dispatch on main tests the `ref` input it names.
export const REVIEWED_CHECKOUT_REF = "${{ github.event.merge_group.head_sha || github.event.pull_request.head.sha || github.event.inputs.ref || (github.event_name == 'schedule' && github.sha) || github.ref }}";
const SAFE_ID = z.number().int().positive().safe();
const identitySchema = (repository: string) => z.object({ full_name: z.literal(repository) }).passthrough();
const workflowSchema = (workflow: string) => z.object({ id: SAFE_ID, path: z.literal(workflow) }).passthrough();
const runSchema = (repository: string, workflow: string, branch: string) => z.object({ id: SAFE_ID, event: z.enum(["workflow_dispatch", "schedule"]),
  status: z.literal("completed"), conclusion: z.literal("success"), head_branch: z.literal(branch),
  head_sha: commitSchema, path: z.literal(workflow), workflow_id: SAFE_ID, run_attempt: SAFE_ID,
  repository: identitySchema(repository), head_repository: identitySchema(repository) }).passthrough();
const jobSchema = z.object({ id: SAFE_ID, run_id: SAFE_ID, run_attempt: SAFE_ID, name: z.string(),
  status: z.string(), conclusion: z.string().nullable(), steps: z.array(ciStepSchema).max(100) }).passthrough();
const jobsSchema = z.object({ total_count: z.number().int().nonnegative().max(100), jobs: z.array(jobSchema).max(100) }).passthrough();
const contentsSchema = z.object({ encoding: z.literal("base64"), content: z.string().min(1) }).passthrough();
const producerStepSchema = z.object({ name: z.string().optional(), id: z.string().optional(),
  uses: z.string().optional(), run: z.string().optional(), env: z.record(z.unknown()).optional(),
  with: z.record(z.unknown()).optional() }).passthrough();
const producerSchema = z.object({ jobs: z.object({ "desktop-e2e": z.object({ steps: z.array(producerStepSchema) }).passthrough() }).passthrough() }).passthrough();

/** Reads canonical live GitHub evidence for the actual grant's locator; it cannot dispatch or accept an attestation. */
export function verifyExternalCi(value: ReturnType<typeof syncContext>, input: { headSha: string; treeSha: string; inputSha256: string }) {
  const locator = value.context.mainSyncCiRun;
  if (!locator || value.purpose !== "handoff") throw new MainSyncError("Handoff required E2E is incomplete; Root-bound real CI evidence is needed");
  const root = value.place.root;
  const ci = mainSyncRecipe(root).ci;
  if (!ci) throw new MainSyncError("The repository declares no CI producer for required E2E; handoff remains incomplete");
  const origin = spawnSync("git", ["-C", root, "config", "--get", "remote.origin.url"], { encoding: "utf8", timeout: 10000 });
  const repository = origin.status === 0 ? githubRepository(origin.stdout.trim()) : null;
  if (!repository) throw new MainSyncError("The session's origin is not a GitHub repository; no CI evidence can be read");
  const workflowPath = ci.workflow;
  const branch = defaultBranchName((...args) => git(root, args));
  const workflow = workflowSchema(workflowPath).parse(apiJson(root, `repos/${repository}/actions/workflows/${workflowPath.split("/").at(-1)}`));
  const run = runSchema(repository, workflowPath, branch).parse(apiJson(root, `repos/${repository}/actions/runs/${locator.runId}`));
  if (run.id !== locator.runId || run.run_attempt !== locator.attempt || run.workflow_id !== workflow.id) throw new MainSyncError("CI run/workflow/attempt differs from the actual source grant");
  const contents = contentsSchema.parse(apiJson(root, `repos/${repository}/contents/${workflowPath}?ref=${run.head_sha}`));
  const test = reviewedProducer(Buffer.from(contents.content, "base64").toString("utf8"));
  const jobs = jobsSchema.parse(apiJson(root, `repos/${repository}/actions/runs/${run.id}/attempts/${locator.attempt}/jobs?per_page=100`));
  if (jobs.jobs.length !== jobs.total_count) throw new MainSyncError("Required CI job set is incomplete");
  const desktop = only(jobs.jobs.filter((job) => job.name === "desktop-e2e"));
  requireJob(desktop, run.id, locator.attempt);
  const checkoutStep = requiredStep(desktop.steps, "Checkout repository");
  const testStep = requiredStep(desktop.steps, "Run Electron e2e");
  const log = apiText(root, `repos/${repository}/actions/jobs/${desktop.id}/logs`, true);
  const checkoutSha = checkedSourceFromJobLog(log, checkoutStep, testStep, test.run.trimStart().split("\n")[0]!.trim());
  if (checkoutSha !== input.headSha) throw new MainSyncError("Actual CI checkout differs from the owned committed handoff result");
  const current = runSchema(repository, workflowPath, branch).parse(apiJson(root, `repos/${repository}/actions/runs/${locator.runId}`));
  if (current.run_attempt !== run.run_attempt || current.workflow_id !== run.workflow_id || current.head_sha !== run.head_sha) throw new MainSyncError("CI run identity changed during verification; no handoff completion was issued");
  return ciEvidenceSchema.parse({ runId: run.id, attempt: locator.attempt, workflowId: workflow.id,
    definitionSha: run.head_sha, checkoutSha, treeSha: input.treeSha, inputSha256: input.inputSha256,
    verifiedAt: new Date().toISOString(), jobs: [{ jobId: desktop.id, name: desktop.name,
      conclusion: "success", logSha256: digest(log) }] });
}

/** The loaded-main desktop-e2e producer's trusted checkout and test interface. */
export function reviewedProducer(workflowText: string) {
  const steps = producerSchema.parse(parse(workflowText)).jobs["desktop-e2e"].steps;
  const checkout = only(steps.filter((step) => step.name === "Checkout repository"));
  const test = only(steps.filter((step) => step.name === "Run Electron e2e"));
  if (!checkout.uses?.startsWith("actions/checkout@") || checkout.with?.ref !== REVIEWED_CHECKOUT_REF
    || !test.run || digest(test.run) !== REVIEWED_ELECTRON_RUN_SHA256) throw new MainSyncError("Pinned loaded-main CI producer has no recognized trusted source/verdict interface");
  return { ...test, run: test.run };
}

function requiredStep(steps: CiStep[], name: string) {
  const step = only(steps.filter((item) => item.name === name));
  if (step.status !== "completed" || step.conclusion !== "success") throw new MainSyncError("Required CI step is missing, skipped, canceled or unsuccessful");
  return step;
}
function requireJob(job: z.infer<typeof jobSchema>, runId: number, attempt: number) {
  if (job.run_id !== runId || job.run_attempt !== attempt || job.status !== "completed" || job.conclusion !== "success") throw new MainSyncError("Required CI job is missing, skipped, canceled or unsuccessful");
}
function only<T>(items: T[]) {
  if (items.length !== 1) throw new MainSyncError("CI identity is missing or ambiguous");
  return items[0]!;
}
function apiJson(root: string, path: string): unknown { return capturedJson(apiText(root, path)); }
function apiText(root: string, path: string, logs = false) {
  const result = spawnSync("gh", ["api", path, ...(logs ? ["--allow-escape-sequences"] : [])], {
    cwd: root, encoding: "utf8", timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new MainSyncError("Real GitHub CI evidence could not be read; no coverage completion was issued");
  return result.stdout;
}
