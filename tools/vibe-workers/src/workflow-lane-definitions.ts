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

type Fields = Record<string, unknown>;
type SuiteStep = {
  name: string; run: string; directory: string; shell: string; env: Record<string, string>;
  omittedEnv: string[]; skip: string | null; directSkip: string | null; conditional: boolean;
};
type SuitePlan = { job: string; index: number; before: SuiteStep[]; suite: SuiteStep; services: unknown; usesServices: boolean };
type StepIdentity = { job: string; index: number };

/** A YAML mapping's fields, or null for any other value. */
const fields = (value: unknown): Fields | null => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;

function suiteWorkflow(source: string) {
  const document = parseDocument(source, { uniqueKeys: true });
  if (document.errors.length) throw new Error("invalid workflow YAML");
  return fields(document.toJS({ maxAliasCount: 100 }));
}

/** Whether a command or its environment names a declared service endpoint. */
function usesService(run: string, stepEnv: Fields, inherited: Fields, services: Fields): boolean {
  const referenced = [...run.matchAll(/\$(?:\{)?([A-Za-z_][\w]*)/g)].map(match => inherited[match[1]!]);
  // Integration scripts receive inherited connection settings even when the shell line doesn't expand them.
  const effective = /\btest:(?:integration|compatibility|e2e)\b/.test(run) ? { ...inherited, ...stepEnv } : stepEnv;
  const suiteEnv = Object.values(effective);
  const hostPort = Object.entries(effective).some(([key, host]) => /(?:^|_)HOST$|^PGHOST$/.test(key) && typeof host === "string"
    && Object.entries(services).some(([name, service]) => {
      if (host === name) return true;
      const port = effective[key.replace(/HOST$/, "PORT")];
      const ports = fields(service)?.ports;
      return ["localhost", "127.0.0.1"].includes(host) && port !== undefined && Array.isArray(ports)
        && ports.some(mapping => String(mapping).startsWith(String(port) + ":"));
    }));
  return hostPort || [run, ...Object.values(stepEnv), ...referenced, ...suiteEnv].some(value => typeof value === "string" &&
    Object.entries(services).some(([service, definition]) => {
      if (value.includes("job.services." + service + ".")) return true;
      const ports = fields(definition)?.ports;
      return [...value.matchAll(/:\/\/(?:[^/\s@]+@)?([a-z0-9.-]+)(?::(\d+))?(?=[/\s?#"']|$)/gi)].some(([, host, port]) =>
        host === service || (["localhost", "127.0.0.1"].includes(host!) && Array.isArray(ports) &&
          ports.some(mapping => String(mapping).startsWith(port + ":"))));
    }));
}

/** Read command lines with a concrete connection to declared services, including in runner-only workflows. */
export function workflowServiceJobs(source: string) {
  const workflow = suiteWorkflow(source);
  return Object.entries(fields(workflow?.jobs) ?? {}).flatMap(([name, value]) => {
    const job = fields(value);
    const services = fields(job?.services);
    if (!services || !Object.keys(services).length || !Array.isArray(job?.steps)) return [];
    const inherited = { ...fields(workflow?.env), ...fields(job.env) };
    const commands = job.steps.flatMap(item => {
      const step = fields(item);
      if (typeof step?.run !== "string") return [];
      return step.run.replace(LINE_CONTINUATION, " ").split(/\r?\n/).map(line => line.trim())
        .filter(line => usesService(line, fields(step.env) ?? {}, inherited, services));
    });
    return commands.length ? [{ name, commands }] : [];
  });
}

const isLiteral = (item: unknown): boolean => ["string", "number", "boolean"].includes(typeof item) && !/\$\{\{|\0/.test(String(item));
const APT_PROVISION = /(?:^|[\s;&|(])(?:sudo\s+)?apt(?:-get)?(?:\s+-\S+(?:\s+[^\s-]\S*)?)*?\s+(?:install|update)\b/m;
const LINE_CONTINUATION = /\\\r?\n/g;
const RUNNER_FILE = /\$\{?(GITHUB_(?:ENV|OUTPUT|PATH|STEP_SUMMARY))\b/;

/**
 * Read a committed suite with its workflow/job/step env, prior run steps and declared services. A string uses the
 * existing marker search. A job/index binds an already discovered step. With no selector, inventory all run steps.
 * A direct caller handles the selected step's condition and omitted env independently of the workflow runner.
 */
export function workflowSuiteSteps(source: string, selector: string | StepIdentity): SuitePlan;
export function workflowSuiteSteps(source: string): SuitePlan[];
export function workflowSuiteSteps(source: string, selector?: string | StepIdentity): SuitePlan | SuitePlan[] {
  const workflow = suiteWorkflow(source);
  const defaults = (scope: Fields | null): Fields | null => fields(fields(scope?.defaults)?.run);
  const found: SuitePlan[] = [];
  for (const [name, value] of Object.entries(fields(workflow?.jobs) ?? {})) {
    if (typeof selector === "object" && selector.job !== name) continue;
    const job = fields(value);
    if (!job || !Array.isArray(job.steps)) continue;
    const services = fields(job.services) ?? {};
    const inherited = { ...fields(workflow?.env), ...fields(job.env) };
    const preceding: SuiteStep[] = [];
    for (const [index, item] of job.steps.entries()) {
      const step = fields(item);
      if (typeof step?.run !== "string") continue;
      const run = step.run;
      const stepEnv = fields(step.env) ?? {};
      const envEntries = Object.entries({ ...inherited, ...stepEnv });
      const literal = ([key, value]: [string, unknown]) => /^[A-Za-z_][\w]*$/.test(key) && isLiteral(value);
      const omittedEnv = envEntries.filter(entry => !literal(entry)).map(([key]) => key);
      const env = Object.fromEntries(envEntries.filter(literal).map(([key, value]) => [key, String(value)]));
      const condition = step.if === undefined ? null : String(step.if).replace(/^\$\{\{\s*|\s*\}\}$/g, "").trim();
      const conditional = condition !== null && !["success()", "always()", "true"].includes(condition);
      const directory = step["working-directory"] ?? defaults(job)?.["working-directory"] ?? defaults(workflow)?.["working-directory"] ?? ".";
      const shell = step.shell ?? defaults(job)?.shell ?? defaults(workflow)?.shell ?? "bash";
      const runnerFile = RUNNER_FILE.exec(run)?.[1];
      const directSkip = /\$\{\{/.test(run) ? "it needs GitHub expressions or secrets"
        : APT_PROVISION.test(run.replace(LINE_CONTINUATION, " ")) ? "it provisions the machine with apt, which the cloud setup script owns"
        : runnerFile ? `it writes ${runnerFile}, a file only GitHub's runner reads` : null;
      const skip = conditional ? `its condition ${condition} is not plain success`
        : step.env !== undefined && (!fields(step.env) || !Object.values(stepEnv).every(isLiteral)) ? "its env needs GitHub expressions or secrets"
        : directSkip;
      const suite = { name: typeof step.name === "string" ? step.name : `step ${index + 1}`, run,
        directory: String(directory), shell: String(shell), env, omittedEnv, conditional, skip, directSkip };
      const selected = selector === undefined || (typeof selector === "string" ? run.includes(selector) : selector.index === index);
      if (selected) {
        found.push({ job: name, index, before: [...preceding], suite, services: job.services,
          usesServices: usesService(run, stepEnv, inherited, services) });
        if (selector !== undefined) break;
      }
      preceding.push(suite);
    }
  }
  if (selector === undefined) return found;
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
