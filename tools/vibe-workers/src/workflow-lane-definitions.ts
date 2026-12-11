export { workspacePackages } from "./workspace-packages.js";
import { parseDocument } from "yaml";
import { z } from "zod";

const workflowScalar = z.union([z.string(), z.number().finite(), z.boolean()]);
const workflowRun = z.object({ "working-directory": z.string().optional(), shell: z.string().optional() }).strict();
const condition = z.union([z.string(), z.boolean()]).refine(value => {
  if (typeof value === "boolean") return true;
  let expression = value.trim();
  if (expression.startsWith("${{") && expression.endsWith("}}")) expression = expression.slice(3, -2).trim();
  return /^(?:true|false|always\(\)|success\(\)|failure\(\)|cancelled\(\))$/.test(expression)
    || /^github\.event_name\s*(?:==|!=)\s*(['"])[a-z_]+\1$/.test(expression);
}, "unsupported workflow condition");
const workflowStep = z.object({ run: z.string().min(1).optional(), uses: z.string().min(1).optional(),
  with: z.record(workflowScalar).optional(), name: z.string().optional(), id: z.string().optional(),
  "working-directory": z.string().optional(), shell: z.string().optional(), env: z.record(workflowScalar).optional(),
  if: condition.optional(), "timeout-minutes": z.number().int().positive().optional(), "continue-on-error": z.boolean().optional(),
}).strict().refine(step => Boolean(step.run) !== Boolean(step.uses), "step needs exactly one run or uses")
  .refine(step => !step.run || step.with === undefined, "run steps cannot have action inputs")
  .refine(step => !step.uses || step.shell === undefined && step["working-directory"] === undefined, "action steps cannot have shell/cwd");
const workflowJob = z.object({ steps: z.array(workflowStep).min(1), env: z.record(workflowScalar).optional(), name: z.string().optional(),
  services: z.record(z.unknown()).optional(),
  "runs-on": z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]), if: condition.optional(),
  "timeout-minutes": z.number().int().positive().optional(), "continue-on-error": z.boolean().optional(),
  needs: z.union([z.string(), z.array(z.string())]).optional(), permissions: z.union([z.string(), z.record(z.string())]).optional(),
  defaults: z.object({ run: workflowRun.optional() }).strict().optional(),
  strategy: z.object({ matrix: z.record(z.unknown()).optional(), "fail-fast": z.boolean().optional(), "max-parallel": z.number().int().positive().optional() }).strict().optional(),
}).strict();
const concurrency = z.union([z.string(), z.object({ group: z.string(), "cancel-in-progress": z.boolean().optional() }).strict()]);
const laneWorkflow = z.object({ jobs: z.record(workflowJob), env: z.record(workflowScalar).optional(),
  name: z.string().optional(), on: z.union([z.string(), z.array(z.string()), z.record(z.unknown())]), concurrency: concurrency.optional(), permissions: z.union([z.string(), z.record(z.string())]).optional(),
  "run-name": z.string().optional(), defaults: z.object({ run: workflowRun.optional() }).strict().optional(),
}).strict();
type WorkflowLane = { name: string; job: string; matrix: Record<string, string | number | boolean>; command: string };

/** Bind the entire supported declared execution shape, not just shell steps. This identifies a definition, not proof of execution. */
export function workflowLaneDefinitions(source: string): WorkflowLane[] {
  const document = parseDocument(source, { uniqueKeys: true });
  if (document.errors.length || document.warnings.length) throw new Error("invalid/unsupported workflow YAML");
  const workflow = laneWorkflow.parse(document.toJS({ maxAliasCount: 0 }));
  const { jobs, ...globals } = workflow;
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort().map(([key, item]) => [key, canonical(item)]));
    if (value !== null && !["string", "boolean", "number"].includes(typeof value) || typeof value === "number" && !Number.isFinite(value)) throw new Error("non-JSON workflow execution field");
    return value;
  };
  const lanes: WorkflowLane[] = [];
  for (const [job, value] of Object.entries(jobs)) {
    const matrix = value.strategy?.matrix;
    let rows: Record<string, string | number | boolean>[] = [{}];
    if (matrix) {
      if (Object.keys(matrix).length !== 1 || !Array.isArray(matrix.include)) throw new Error("unsupported workflow matrix; use literal include rows");
      rows = z.array(z.record(workflowScalar)).min(1).max(100).parse(matrix.include);
    }
    for (const row of rows) {
      const expand = (input: unknown, at: string[] = []): unknown => {
        if (Array.isArray(input)) return input.map((item, index) => expand(item, [...at, String(index)]));
        if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).map(([field, item]) => [field, expand(item, [...at, field])]));
        if (typeof input !== "string") return input;
        const text = input.replace(/\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, field: string) => {
          if (row[field] === undefined) throw new Error("unknown workflow matrix operand"); return String(row[field]);
        });
        if (/\$\{\{/.test(text)) {
          const run = at.length === 3 && at[0] === "steps" && at[2] === "run";
          const predicate = at.length === 1 && at[0] === "if" || at.length === 3 && at[0] === "steps" && at[2] === "if";
          if (!run && !predicate || run && [...text.matchAll(/\$\{\{(.*?)\}\}/g)].some(match => match[1]?.trim() !== "github.event.pull_request.base.ref")) throw new Error("unsupported dynamic execution field");
        }
        return text;
      };
      const expanded = workflowJob.parse(expand(value));
      const boundGlobals = { ...globals, ...(globals.env ? { env: expand(globals.env, ["env"]) } : {}), ...(globals.defaults ? { defaults: expand(globals.defaults, ["defaults"]) } : {}) };
      for (const step of expanded.steps) if (step.uses && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[A-Za-z0-9_./-]+$/.test(step.uses)) throw new Error("unsupported local/dynamic action reference");
      const name = Object.keys(row).length ? `${job}[${JSON.stringify(row)}]` : job;
      if (lanes.some(lane => lane.name === name)) throw new Error("duplicate workflow lane");
      lanes.push({ name, job, matrix: row, command: JSON.stringify(canonical({ version: 1, workflow: boundGlobals, job: expanded, matrix: row })) });
      if (lanes.length > 200) throw new Error("workflow lane expansion bound exceeded");
    }
  }
  if (!lanes.length) throw new Error("workflow has no lanes");
  return lanes;
}

type SuiteStep = { name: string; run: string; directory: string; env: Record<string, string>; skip: string | null };
type SuitePlan = { job: string; before: SuiteStep[]; suite: SuiteStep };
type Fields = Record<string, unknown>;

/** A YAML mapping's fields, or null for any other value. */
const fields = (value: unknown): Fields | null => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;

/** Read steps with a concrete connection to a declared service, even in workflows with runner-only expressions. */
export function workflowServiceJobs(source: string) {
  const document = parseDocument(source, { uniqueKeys: true });
  if (document.errors.length) throw new Error("invalid workflow YAML");
  const workflow = fields(document.toJS({ maxAliasCount: 100 }));
  const jobs = fields(workflow?.jobs) ?? {};
  return Object.entries(jobs).flatMap(([name, value]) => {
    const job = fields(value);
    const services = Object.entries(fields(job?.services) ?? {});
    if (services.length === 0 || !Array.isArray(job?.steps)) return [];
    const commands = job.steps.flatMap(step => {
      const run = fields(step)?.run;
      if (typeof run !== "string") return [];
      const stepEnv = fields(fields(step)?.env) ?? {};
      const inherited = { ...fields(workflow?.env), ...fields(job.env) };
      return run.replace(/\\\r?\n/g, " ").split(/\r?\n/).map(line => line.trim()).filter(line => {
        const referenced = [...line.matchAll(/\$(?:\{)?([A-Za-z_][\w]*)/g)].map(match => inherited[match[1]!]);
        return [line, ...Object.values(stepEnv), ...referenced].some(value => typeof value === "string" &&
          services.some(([service, definition]) => {
            if (value.includes("job.services." + service + ".")) return true;
            const ports = fields(definition)?.ports;
            return [...value.matchAll(/:\/\/(?:[^/\s@]+@)?([a-z0-9.-]+)(?::(\d+))?(?=[/\s?#"']|$)/gi)].some(([, host, port]) =>
              host === service || (["localhost", "127.0.0.1"].includes(host!) && Array.isArray(ports) &&
                ports.some(mapping => String(mapping).startsWith(port + ":"))));
          }));
      });
    });
    return commands.length ? [{ name, commands }] : [];
  });
}

const isLiteral = (item: unknown): boolean => ["string", "number", "boolean"].includes(typeof item) && !/\$\{\{/.test(String(item));

/** The literals of these env scopes, the last scope winning; a key whose winning value is an expression is dropped. */
const literalEnv = (...scopes: unknown[]): Record<string, string> =>
  Object.fromEntries(Object.entries<unknown>(Object.assign({}, ...scopes.map(fields))).filter(([, item]) => isLiteral(item)).map(([key, item]) => [key, String(item)]));

// An apt or apt-get install or update, with any options (`-y`, `-o Key=value`) between the command and its verb.
const APT_PROVISION = /(?:^|[\s;&|(])(?:sudo\s+)?apt(?:-get)?(?:\s+-\S+(?:\s+[^\s-]\S*)?)*?\s+(?:install|update)\b/m;
const LINE_CONTINUATION = /\\\r?\n/g;
// A file the GitHub runner hands each step and reads back after it; nothing in a cloud lane provides or applies one.
const RUNNER_FILE = /\$\{?(GITHUB_(?:ENV|OUTPUT|PATH|STEP_SUMMARY))\b/;

/**
 * The committed job whose `run` step contains `marker`, read as CI runs it: the `run` steps before that suite step (in
 * order, each with its working directory and literal env) and the suite step itself. A step the cloud cannot run as
 * committed carries why in `skip` (it needs GitHub expressions or secrets, a condition other than success, provisions
 * the machine with apt, which the cloud setup script owns, or writes a runner file such as GITHUB_ENV, which no cloud
 * lane provides or applies to later steps). Actions (`uses`) are the runner's own setup and are left out.
 * Unlike workflowLaneDefinitions, this reads any workflow, since a suite job may use expressions in steps it skips.
 */
export function workflowSuiteSteps(source: string, marker: string): SuitePlan {
  const document = parseDocument(source, { uniqueKeys: true });
  if (document.errors.length) throw new Error("invalid workflow YAML");
  const workflow = fields(document.toJS({ maxAliasCount: 0 }));
  const jobs = fields(workflow?.jobs) ?? {};
  const defaults = (scope: Fields | null): unknown => fields(fields(scope?.defaults)?.run)?.["working-directory"];
  const directoryOf = (job: Fields, step: Fields): string => {
    const directory = step["working-directory"] ?? defaults(job) ?? defaults(workflow) ?? ".";
    return typeof directory === "string" ? directory : ".";
  };
  const found: SuitePlan[] = [];
  for (const [name, value] of Object.entries(jobs)) {
    const job = fields(value);
    const steps = job && Array.isArray(job.steps) ? job.steps.map((step: unknown) => fields(step)) : [];
    const at = steps.findIndex((step) => typeof step?.run === "string" && step.run.includes(marker));
    const suite = steps[at];
    if (!job || at < 0 || !suite) continue;
    const read = (step: Fields, index: number): SuiteStep => {
      const run = String(step.run);
      const env = step.env === undefined ? {} : fields(step.env);
      const condition = step.if === undefined ? null : String(step.if).replace(/^\$\{\{\s*|\s*\}\}$/g, "").trim();
      const runnerFile = RUNNER_FILE.exec(run)?.[1];
      const skip = condition !== null && !["success()", "always()", "true"].includes(condition) ? `its condition ${condition} is not plain success`
        : !env || !Object.values(env).every(isLiteral) ? "its env needs GitHub expressions or secrets"
        : /\$\{\{/.test(run) ? "it needs GitHub expressions or secrets"
        : APT_PROVISION.test(run.replace(LINE_CONTINUATION, " ")) ? "it provisions the machine with apt, which the cloud setup script owns"
        : runnerFile ? `it writes ${runnerFile}, a file only GitHub's runner reads`
        : null;
      return { name: typeof step.name === "string" ? step.name : `step ${index + 1}`, run, directory: directoryOf(job, step), env: literalEnv(workflow?.env, job.env, env), skip };
    };
    const before = steps.slice(0, at).flatMap((step, index) => step && typeof step.run === "string" ? [read(step, index)] : []);
    found.push({ job: name, before, suite: read(suite, at) });
  }
  const [plan, extra] = found;
  if (!plan || extra) throw new Error(plan ? "more than one committed job runs the suite" : "no committed job runs the suite");
  return plan;
}

/** Read standard Bitbucket pipeline selectors without interpreting or running scripts. */
export function bitbucketPipelineSelectors(source: string) {
  const doc = parseDocument(source, { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error("invalid Bitbucket Pipelines YAML");
  const pipelineSteps = z.array(z.unknown()).min(1);
  const bitbucketPipelines = z.object({
    default: pipelineSteps.optional(),
    branches: z.record(pipelineSteps).optional(),
    "pull-requests": z.record(pipelineSteps).optional(),
    custom: z.record(pipelineSteps).optional(),
  }).passthrough();
  // Converting only the selector keys also permits ordinary step aliases and merge keys.
  const pipelines = doc.get("pipelines", true);
  if (!pipelines) throw new Error("Bitbucket Pipelines configuration has no pipelines mapping");
  const config = bitbucketPipelines.parse(doc.toJS({ maxAliasCount: 100 }).pipelines);
  return {
    default: config.default !== undefined,
    branches: Object.keys(config.branches ?? {}),
    "pull-requests": Object.keys(config["pull-requests"] ?? {}),
    custom: Object.keys(config.custom ?? {}),
  };
}
