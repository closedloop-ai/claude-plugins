// Classify immutable Git objects and evaluate pre-push database evidence.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { readEvidence, evidenceObject } from "./handoff-evidence.mjs";

const { posix } = path;
export const DATABASE_REVIEW_ROLE = "vibe-database-reviewer";
const OID = /^(?:[\da-f]{40}|[\da-f]{64})$/;
const SOURCE = /\.(?:[cm]?[jt]sx?|py|go|rb|java|kt|cs|rs)$/i;
const TEST = /(?:^|\/)(?:__tests__|__mocks__|fixtures|tests?)\/|\b(?:test|spec|fixture|mock)s?[.-][^/]+$/i;
const DB_PATH = /(?:^|\/)(?:database|db|prisma|migrations?|sql|query-services?|cron)(?:\/|$)|\.(?:sql|prisma)$|(?:^|\/)(?:[^/]+[-_.])?(?:sql|queries|query|cron|schema|migration)\.[cm]?[jt]sx?$/i;
const WORKFLOW = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;
const DB_CONFIG = /(?:^|\/)(?:vercel\.json|wrangler\.(?:toml|jsonc?)|[^/]*(?:schedule|cron)[^/]*\.(?:ya?ml|json|toml))$/i;
const LIVE_DB_PATH = /(?:^|\/)(?:routes?|crons?|jobs?|desktop|schemas?|migrations?)(?:\/|\.|$)|\.prisma$/i;
const SERVICE_PATH = /(?:^|\/)(?:services?|[^/]+[-.]service)(?:\/|\.|$)/i;
const LIVE_REGISTRATION = /\b(?:export\s+(?:async\s+)?(?:function|const)\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b|(?:app|router)\s*\.\s*(?:get|post|put|patch|delete|route|listen)\s*\(|(?:cron|scheduler)\s*\.\s*(?:schedule|register)\s*\(|ipcMain\s*\.\s*(?:handle|on)\s*\()/;
const DB_CODE = /\b(?:SELECT\s+[\s\S]{0,500}?\s+FROM|INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+[\w."']+\s+SET|(?:ALTER|CREATE|DROP)\s+(?:TABLE|INDEX)|NOT\s+EXISTS\s*\(|PrismaClient|prisma\s*\.\s*(?:sql|raw|join|empty)\b)|\.\s*\$(?:queryRaw(?:Unsafe)?|executeRaw(?:Unsafe)?|transaction)\b|['"](?:@prisma\/client|drizzle-orm(?:\/[^'"]*)?|sequelize|typeorm|knex|kysely|sqlalchemy|psycopg(?:2)?|pg)['"]|\.\s*(?:findUnique(?:OrThrow)?|findFirst(?:OrThrow)?|findMany|findByPk|createMany(?:AndReturn)?|updateMany(?:AndReturn)?|deleteMany|upsert|groupBy)\s*(?:\?\.)?\s*\(|\b(?:prisma|orm|db|tx|trx|client)\s*(?:\?\.|\.)[\w\s$.?]*(?:\.\s*)?(?:aggregate|count|query|execute|select|insert|update|delete|create)\s*\(/i;
const SCHEDULE = /\b(?:cron|crons|schedule|scheduled|crontab|CronJob|cronSchedule)\b/i;
const IMPORT = /(?:\bfrom\s*|\b(?:import|require)\s*(?:\(\s*)?)['"]([^'"\r\n]+)['"]/g;

function localGit(worktree) {
  return (...args) => execFileSync("git", ["-C", worktree, ...args], {
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveCommit(git, ref, name) {
  if (typeof ref !== "string" || !ref.trim()) throw new Error(`database gate needs a ${name} commit`);
  try {
    const oid = git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
    if (OID.test(oid)) return oid;
  } catch { /* A missing ref is a refusal, including on the remote read path. */ }
  throw new Error(`database gate cannot verify the ${name} commit`);
}

function changedEntries(git, base, head) {
  const raw = git("diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", base, head, "--");
  if (!raw) return [];
  const parts = raw.split("\0");
  if (parts.pop() !== "" || parts.length % 2 !== 0) throw new Error("database gate received an incomplete Git diff");
  const changed = [];
  for (let i = 0; i < parts.length; i += 2) {
    const row = /^:(\d{6}) (\d{6}) ([\da-f]+) ([\da-f]+) [ADMT]$/.exec(parts[i]);
    if (!row || !OID.test(row[3]) || !OID.test(row[4]) || !parts[i + 1] || parts[i + 1].includes("\uFFFD")) {
      throw new Error("database gate received an unsupported Git diff entry");
    }
    changed.push({ file: parts[i + 1], before: { mode: row[1], oid: row[3] }, after: { mode: row[2], oid: row[4] } });
  }
  return changed;
}

function version(git, commit) {
  const blobs = new Map();
  let tree;
  const read = oid => {
    if (!blobs.has(oid)) blobs.set(oid, git("cat-file", "blob", oid));
    return blobs.get(oid);
  };
  const files = () => {
    if (tree) return tree;
    tree = new Map(git("ls-tree", "-r", "-z", commit).split("\0").filter(Boolean).map(row => {
      const match = /^(\d{6}) (blob|commit) ([\da-f]+)\t([\s\S]+)$/.exec(row);
      if (!match) throw new Error("database gate could not read the Git tree");
      return [match[4], { mode: match[1], oid: match[3] }];
    }));
    return tree;
  };
  const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
  function imports(file, source) {
    const specs = [...source.matchAll(IMPORT)].map(match => match[1]);
    const resolved = new Set();
    for (const spec of specs) {
      const relative = spec.startsWith(".");
      const alias = /^[@~]\//.test(spec);
      const scoped = /^@[^/]+\/[^/]+\//.test(spec);
      if (!relative && !alias && !scoped) continue;
      const names = [relative ? posix.normalize(posix.join(posix.dirname(file), spec)) : spec.slice(spec.indexOf("/") + 1)];
      if (scoped) names.push(names[0].replace(/^([^/]+)\//, "$1/src/"));
      if (/\.[cm]?js$/.test(names[0])) names.push(names[0].replace(/\.[cm]?js$/, ""));
      const candidates = names.flatMap(name => [name, ...extensions.flatMap(ext => [name + ext, `${name}/index${ext}`])]);
      const index = files();
      const destinations = relative ? candidates.filter(name => index.has(name))
        : [...index.keys()].filter(name => candidates.some(suffix => name === suffix || name.endsWith(`/${suffix}`)));
      for (const name of destinations) if ((SOURCE.test(name) || DB_PATH.test(name) || DB_CONFIG.test(name) || WORKFLOW.test(name)) && !TEST.test(name)) resolved.add(name);
    }
    return resolved;
  }
  function signature(file, entry) {
    if (!entry || /^0+$/.test(entry.oid)) return null;
    if (entry.mode === "160000" || entry.mode === "120000") return "linked source requires database impact review";
    const source = read(entry.oid);
    if (source.includes("\0") || source.includes("\uFFFD")) throw new Error(`database gate cannot read source ${JSON.stringify(file)}`);
    return DB_CODE.test(source) ? "SQL or ORM query" : null;
  }
  const inspected = new Map();
  const importCache = new Map();
  function reachable(file, entry, matches) {
    const pending = [[file, entry]];
    const seen = new Set();
    for (let i = 0; i < pending.length; i += 1) {
      const [name, object] = pending[i];
      if (seen.has(name)) continue;
      seen.add(name);
      if (matches(name, object)) return name;
      if (object?.mode?.startsWith("100") && !/^0+$/.test(object.oid)) {
        if (!importCache.has(name)) importCache.set(name, imports(name, read(object.oid)));
        for (const target of importCache.get(name)) pending.push([target, files().get(target)]);
      }
    }
    return null;
  }
  const reaches = (file, statement) => {
    const entry = files().get(file);
    return Boolean(entry?.mode.startsWith("100") && reachable(file, entry, name => name === statement));
  };
  return {
    read, signature, reaches,
    hasFile: file => files().get(file)?.mode.startsWith("100"),
    entryPoint(file, statement) {
      const entry = files().get(file);
      if (!entry?.mode.startsWith("100")) return null;
      if (LIVE_REGISTRATION.test(read(entry.oid))) return "live";
      return reaches(file, statement) ? "offline" : null;
    },
    dependencies(file, entry) {
      if (!inspected.has(file)) inspected.set(file, reachable(file, entry,
        (name, object) => name !== file && (DB_PATH.test(name) || signature(name, object))));
      return inspected.get(file);
    },
  };
}

function scheduleChanged(file, entry, before, after) {
  const read = (view, object) => /^0+$/.test(object.oid) ? "" : view.read(object.oid);
  const left = read(before, entry.before);
  const right = read(after, entry.after);
  if (posix.basename(file) === "vercel.json") {
    return JSON.stringify(JSON.parse(left || "{}").crons ?? []) !== JSON.stringify(JSON.parse(right || "{}").crons ?? []);
  }
  if (WORKFLOW.test(file)) {
    const schedule = source => source.split(/\r?\n/).filter(line => /^\s*(?:schedule:|-?\s*cron:)/.test(line)).join("\n");
    return schedule(left) !== schedule(right);
  }
  return SCHEDULE.test(left) || SCHEDULE.test(right);
}

/** Resolve and classify the committed comparison. Git or source failures are errors, never a clean diff. */
export function classifyDatabaseChange({ worktree, git = localGit(worktree), base, head }) {
  const baseOid = resolveCommit(git, base, "base");
  const headOid = resolveCommit(git, head, "head");
  const changed = changedEntries(git, baseOid, headOid);
  const before = version(git, baseOid);
  const after = version(git, headOid);
  const changes = [];
  for (const entry of changed) {
    const { file } = entry;
    if (TEST.test(file)) continue;
    let reason;
    if ([entry.before.mode, entry.after.mode].includes("160000")) reason = "submodule changed";
    else if (DB_PATH.test(file)) reason = "database or scheduled job path";
    else if ((DB_CONFIG.test(file) || WORKFLOW.test(file)) && scheduleChanged(file, entry, before, after)) reason = "schedule changed";
    else if (SOURCE.test(file)) {
      reason = after.signature(file, entry.after) ?? before.signature(file, entry.before);
      if (!reason) {
        const target = after.dependencies(file, entry.after) ?? before.dependencies(file, entry.before);
        if (target) reason = `calls or imports database source ${target}`;
      }
    }
    if (reason) changes.push({ file, reason });
  }
  return { base: baseOid, head: headOid, changes };
}

const nonempty = value => typeof value === "string" && Boolean(value.trim());
const number = value => Number.isFinite(value) && value >= 0;
const sameRevision = (record, comparison) => record?.base === comparison.base && record.head === comparison.head;
const duplicates = values => new Set(values).size !== values.length;
const entryFile = caller => posix.normalize(caller.entryPoint.trim().split(/[:#]/, 1)[0]);
const traceable = file => SOURCE.test(file) && !TEST.test(file);
const deployTime = caller => caller.kind === "migration";
const migrationPath = file => nonempty(file) && /\.sql$/i.test(file) && posix.normalize(file) === file &&
  !file.split("/").some(part => !part || part === "." || part === "..");

function workloadProblems(workload, comparison, git, advisories) {
  if (!sameRevision(workload, comparison)) return ["workload manifest is missing or does not match the selected base and head"];
  if (!nonempty(workload.databaseOwner) || !Array.isArray(workload.statements) || !workload.statements.length) {
    return ["workload manifest needs a named database owner and statement inventory"];
  }
  const problems = [];
  const revisions = [version(git, comparison.base), version(git, comparison.head)];
  const scheduled = new Set(comparison.changes.filter(change => change.reason === "schedule changed").map(change => change.file));
  const ids = workload.statements.map(item => item?.id);
  if (duplicates(ids)) problems.push("workload manifest statement IDs must be unique");
  for (const file of comparison.changes.map(item => item.file)) {
    if (!workload.statements.some(item => item?.file === file)) problems.push(`${file}: workload manifest has no statement or affected benchmark`);
  }
  for (const statement of workload.statements) {
    if (!nonempty(statement?.id) || !nonempty(statement?.file) || !nonempty(statement?.benchmark)) {
      problems.push("workload manifest statements need an ID, source file and benchmark");
      continue;
    }
    if (statement.flagGated === true && statement.flagOffOnly === true) {
      problems.push(`${statement.id}: workload manifest statement cannot set both flagGated and flagOffOnly`);
    }
    const callers = statement.callers;
    if (!Array.isArray(callers) || !callers.length || duplicates(callers.map(caller => caller?.id))) {
      problems.push(`${statement.id}: workload manifest needs unique caller entries`);
      continue;
    }
    for (const caller of callers) {
      if (!nonempty(caller?.id) || !nonempty(caller.owner) || !nonempty(caller.evidence)) {
        problems.push(`${statement.id}: workload manifest caller needs an ID, owner and evidence`);
        continue;
      }
      if (deployTime(caller)) {
        if (!migrationPath(caller.migration) || !revisions[1].hasFile(caller.migration) || !nonempty(caller.runner)) {
          const problem = `${statement.id}: workload manifest migration caller ${caller.id} needs a committed SQL migration and its deploy runner`;
          problems.push(problem);
          advisories.push(problem);
        }
        continue;
      }
      if (!nonempty(caller.entryPoint) || !["hot", "offline"].includes(caller.kind)
          || !number(caller.executionsPerMinute) || !number(caller.rowsPerExecution) || !number(caller.concurrency)) {
        problems.push(`${statement.id}: workload manifest caller needs entry point, hot/offline and workload figures`);
        continue;
      }
      if (caller.kind !== "offline") continue;
      const entryPoint = entryFile(caller);
      const outcomes = traceable(entryPoint)
        ? revisions.map(revision => revision.entryPoint(entryPoint, statement.file)) : [];
      if (LIVE_DB_PATH.test(entryPoint) || SERVICE_PATH.test(entryPoint) || scheduled.has(entryPoint) || outcomes.includes("live")) {
        problems.push(`${statement.id}: workload manifest caller ${caller.id} records ${caller.entryPoint} as offline, but it is a live entry point`);
      } else if (!outcomes.includes("offline")) {
        problems.push(`${statement.id}: workload manifest offline caller ${caller.id} needs a committed source entry point that reaches ${statement.file}`);
      }
    }
  }
  return problems;
}

const UTILITY = /^\s*(?:SET(?:\s+LOCAL)?|RESET|SHOW)\b[^;]*;?\s*$/i;
const MAINTENANCE = /^\s*(?:ANALYZE|CREATE\s+STATISTICS)\b[^;]*;?\s*$/i;
const DDL = /^\s*(?:(?:CREATE|ALTER|DROP)\s+(?:(?:GLOBAL\s+|LOCAL\s+)?TEMP(?:ORARY)?\s+|UNLOGGED\s+|UNIQUE\s+|OR\s+REPLACE\s+)?(?:TABLE|INDEX|TYPE|SCHEMA|SEQUENCE|(?:MATERIALIZED\s+)?VIEW|DOMAIN|EXTENSION)|TRUNCATE)\b[^;]*;?\s*$/i;
const BLOCKING_INDEX = /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b(?!\s+CONCURRENTLY\b)/i;
const QUOTED_SQL = /'(?:''|[^'])*'|"(?:""|[^"])*"/g;

const STATEMENT_START = /(?:^|[`"']\s*(?:--[^\n]*\n\s*)*)(?:SELECT|WITH|INSERT|UPDATE|DELETE|MERGE)\b|\.\s*(?:\$(?:queryRaw|executeRaw)(?:Unsafe)?|find(?:Unique|First|Many|By)\w*|count|aggregate|groupBy|(?:create|update|delete)(?:Many\w*)?|upsert|select(?:From)?|insert(?:Into)?|query|execute)\s*(?:<[^>]*>\s*)?\(/im;
const SQL_CLAUSE = /\b(?:SELECT|FROM|WHERE|JOIN|ON|AND|OR|EXISTS|GROUP BY|HAVING|ORDER BY|LIMIT|OFFSET|UNION|SET|VALUES|RETURNING)\b/;
const IMPORT_LINE = /^\s*import\b|\brequire\s*\(/;

/** Each hunk's added lines, and the removed query lines it does not add back. */
function queryHunks(git, comparison, file) {
  return git("diff", "--no-ext-diff", "--no-renames", "-U0", comparison.base, comparison.head, "--", file)
    .split(/^@@.*$/m).slice(1).map(hunk => {
      const lines = mark => hunk.split("\n").filter(line => line.startsWith(mark)).map(line => line.slice(1));
      const added = lines("+");
      return { added, removedQuery: lines("-").some(line => !added.includes(line) && !IMPORT_LINE.test(line)
        && (DB_CODE.test(line) || SQL_CLAUSE.test(line))) };
    });
}

/** Text missing from base is a new query only when its hunk starts a statement and removes no query code. */
function editsBaseQuery(git, comparison, file, text) {
  return queryHunks(git, comparison, file).some(({ added, removedQuery }) =>
    added.some(line => line.includes(text)) && (removedQuery || !STATEMENT_START.test(added.join("\n"))));
}

/** A SET line continues an UPDATE, MERGE or ON CONFLICT unless it begins its own statement. */
const beginsStatement = (source, text) => source.split(text).slice(0, -1).every(before => /(?:^|[`"';]|\bBEGIN|(?:^|\n)\s*--[^\n]*)\s*$/i.test(before));

/** Classify an anchored statement and check whether its SQL already exists on base. */
function anchor(git, comparison, statement) {
  const text = statement.sql;
  if (!nonempty(text) || /[\r\n]/.test(text)) return {};
  const migrations = statement.callers.filter(deployTime).map(caller => caller.migration);
  const files = migrations.length ? migrations : [statement.file];
  let ownStatement = true;
  const anchored = files.every(file => {
    try {
      const source = git("show", `${comparison.head}:${file}`);
      ownStatement &&= beginsStatement(source, text);
      return /\.sql$/i.test(file) ? source.split(/\r?\n/).some(line => line.trim() === text.trim()) : source.includes(text);
    } catch { return false; }
  });
  if (!anchored) return {};
  const sql = text.replace(QUOTED_SQL, "quoted").replace(/--.*$/, "");
  const kind = DDL.test(sql) ? "ddl" : MAINTENANCE.test(sql) ? "maintenance" : UTILITY.test(sql) && ownStatement ? "utility" : "query";
  let onBase = true;
  try { git("grep", "-F", "-q", "-e", text, comparison.base, "--"); }
  catch (error) {
    if (error.status !== 1) throw new Error("database gate could not search the base revision");
    onBase = false;
  }
  return { kind, blockingIndex: kind === "ddl" && BLOCKING_INDEX.test(sql), onBase,
    edited: kind === "query" && !onBase && editsBaseQuery(git, comparison, statement.file, text) };
}

/** A measured DDL cell names lock, rewrite and write contention independently of apply time. */
function missingDdlFields(cell) {
  return [
    ...(!nonempty(cell?.lockMode) ? ["lockMode"] : []),
    ...(typeof cell?.tableRewritten !== "boolean" ? ["tableRewritten"] : []),
    ...(!number(cell?.writeBlockedMs) ? ["writeBlockedMs"] : []),
  ];
}

/** The only slowdown limits: a production query over `block` needs approval, and `report` up to `block` is a finding. */
export const SLOWDOWN_LIMITS = Object.freeze({ report: 0.01, block: 0.03, minRuns: 3 });
const RUNS = { warm: "warmMs", uncached: "uncachedMs" };
const round = value => Math.round(value * 1e6) / 1e6;
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const range = values => Math.max(...values) - Math.min(...values);
const buffers = cell => {
  const plan = cell?.explain?.[0]?.Plan;
  return { hit: plan?.["Shared Hit Blocks"], read: plan?.["Shared Read Blocks"] };
};

/** A production query cell names repeated warm and uncached runs and the plan's buffers. */
function missingRunFields(cell) {
  const { hit, read } = buffers(cell);
  const planned = nonempty(cell?.explain?.[0]?.Plan?.["Node Type"]);
  return [
    ...Object.values(RUNS).filter(field => !Array.isArray(cell?.[field]) || cell[field].length < SLOWDOWN_LIMITS.minRuns
      || !cell[field].every(value => number(value) && value > 0))
      .map(field => `${field} (at least ${SLOWDOWN_LIMITS.minRuns} positive run times; batch executions too fast to time)`),
    ...(planned && (!number(hit) || !number(read)) ? ["explain buffers"] : []),
  ];
}

/** Compare run medians. The spread is the wider max-minus-min range, relative to the base median. */
function compareRuns(base, head) {
  const headMs = round(median(head));
  if (!base) return { baseMs: null, headMs, ratio: null, spread: round(range(head) / headMs), verdict: "no-base" };
  const baseMs = round(median(base));
  const ratio = round(median(head) / median(base));
  const slowdown = round(ratio - 1);
  const spread = round(Math.max(range(base), range(head)) / median(base));
  const verdict = spread > 0 && Math.abs(slowdown) <= spread ? "unresolved"
    : slowdown > SLOWDOWN_LIMITS.block ? "slower" : slowdown >= SLOWDOWN_LIMITS.report ? "reported" : "within-limit";
  return { baseMs, headMs, ratio, spread, verdict };
}

/** Compare complete cells for one flag state. A median over the limit blocks even when the spread leaves it unresolved. */
function compareQuery(id, flagState, base, head) {
  const comparison = { statement: id, flagState };
  const slowdowns = [];
  const advisories = [];
  for (const [name, field] of Object.entries(RUNS)) {
    const result = comparison[name] = compareRuns(base?.[field], head[field]);
    if (["no-base", "within-limit"].includes(result.verdict)) continue;
    const over = round(result.ratio - 1) > SLOWDOWN_LIMITS.block;
    const problem = `${id}: flag ${flagState} ${name} runs take ${result.ratio.toFixed(3)}x the base `
      + `(median ${result.baseMs} ms to ${result.headMs} ms, spread ${(result.spread * 100).toFixed(1)}%)`
      + (result.verdict === "unresolved" ? "; unresolved, because the difference is inside the spread between runs" : "")
      + (over ? `; over the ${SLOWDOWN_LIMITS.block * 100}% slowdown limit` : "");
    (over ? slowdowns : advisories).push(problem);
  }
  comparison.buffers = { base: base ? buffers(base) : null, head: buffers(head) };
  return { comparison, slowdowns, advisories };
}

/** Evaluate recorded measurements and explain cells that cannot run at a revision or flag state. */
function costEvidence(cost, workload, comparison, requiredFlag, git, advisories) {
  const measurements = Array.isArray(cost?.measurements) ? cost.measurements : [];
  const valid = sameRevision(cost, comparison) && nonempty(cost.seed) && cost.seedScale === "production"
    && nonempty(cost.seedEvidence) && nonempty(cost.run) && nonempty(cost.runEvidence) && nonempty(cost.flag)
    && (!requiredFlag || cost.flag === requiredFlag) && Array.isArray(cost.measurements);
  const problems = [];
  const notApplicable = [];
  const indexWriteBlocking = [];
  const comparisons = [];
  const slowdowns = [];
  const production = new Set();
  const scheduledFiles = new Set(comparison.changes.filter(change => change.reason === "schedule changed").map(change => change.file));
  let baseRevision;
  let removals;
  for (const statement of workload.statements) {
    const { id, benchmark, file, callers } = statement;
    const offline = !LIVE_DB_PATH.test(file) && !scheduledFiles.has(file) && callers.every(caller => caller.kind === "offline");
    const { kind, blockingIndex, onBase = true, edited } = anchor(git, comparison, statement);
    const compared = (!kind || kind === "query") && !offline && !callers.every(deployTime);
    if (compared) production.add(id);
    const complete = { base: {}, head: {} };
    if (!kind && callers.every(deployTime)) {
      const problem = `${id}: identify the statement with a verbatim SQL line from the committed migration`;
      problems.push(problem);
      advisories.push(problem);
      continue;
    }
    const unreachedOnBase = statement.baseReachable === false && callers.every(caller => {
      if (deployTime(caller)) return false;
      const entryPoint = entryFile(caller);
      baseRevision ??= version(git, comparison.base);
      return traceable(entryPoint) && !baseRevision.reaches(entryPoint, file);
    });
    for (const version of ["base", "head"]) {
      const field = version === "base" ? "baseApplicability" : "flagApplicability";
      for (const flagState of ["off", "on"]) {
        const cells = measurements.filter(item => item?.statement === id && item.version === version && item.flagState === flagState);
        const exempt = version === "base" && (!onBase && !edited || unreachedOnBase) ? "baseApplicability"
          : flagState === "off" && statement.flagGated === true ? "flagApplicability"
          : flagState === "on" && statement.flagOffOnly === true ? "flagApplicability"
          : offline ? field : null;
        if (!cells.length && exempt && nonempty(statement[exempt])) {
          notApplicable.push({ statement: id, version, flagState, status: "N/A", reason: statement[exempt] });
          continue;
        }
        const cell = cells[0];
        const measured = valid && cells.length === 1 && sameRevision(cell, comparison) &&
          cell.seed === cost.seed && cell.run === cost.run && cell.flag === cost.flag &&
          cell.benchmark === benchmark && (compared || number(cell.elapsedMs) && cell.elapsedMs > 0);
        const missingFields = kind === "ddl" ? missingDdlFields(cell) : compared ? missingRunFields(cell) : [];
        const evidenced = kind === "ddl" ? !missingFields.length
          : kind === "maintenance" ? nonempty(cell?.lockMode)
          : kind === "utility" || nonempty(cell?.explain?.[0]?.Plan?.["Node Type"]) && Array.isArray(cell.explain) && !missingFields.length;
        if (!measured || !evidenced) {
          const reason = exempt && !cells.length ? `, or a non-empty ${exempt} reason`
            : version === "base" && edited && nonempty(statement.baseApplicability)
              ? "; the change edits or replaces a base query, so time the base query" : "";
          const evidence = kind === "ddl" ? "DDL evidence (elapsedMs, lockMode, tableRewritten, writeBlockedMs)"
            : kind === "maintenance" ? "timing and lockMode" : "EXPLAIN and timing";
          const missing = missingFields.length && cells.length === 1 ? `; missing or invalid ${missingFields.join(", ")}` : "";
          const problem = `${id}: missing or stale ${version} flag ${flagState} ${evidence}${reason}${missing}`;
          problems.push(problem);
          if (kind === "ddl") advisories.push(problem);
        } else {
          complete[version][flagState] = cell;
          if (blockingIndex) indexWriteBlocking.push({ statement: id, version, flagState, writeBlockedMs: cell.writeBlockedMs });
        }
      }
    }
    for (const flagState of compared ? ["off", "on"] : []) {
      const [base, head] = [complete.base[flagState], complete.head[flagState]];
      const omitted = notApplicable.some(item => item.statement === id && item.version === "base" && item.flagState === flagState);
      if (!head || !base && !omitted) continue;
      const result = compareQuery(id, flagState, base, head);
      comparisons.push(result.comparison);
      slowdowns.push(...result.slowdowns);
      advisories.push(...result.advisories);
    }
    if (kind === "query" && compared && !onBase && !unreachedOnBase && comparisons.some(item => item.statement === id && item.warm.verdict === "no-base")) {
      removals ??= comparison.changes.map(change => change.file)
        .filter(changed => queryHunks(git, comparison, changed).some(hunk => hunk.removedQuery));
      if (removals.length) advisories.push(`${id}: recorded as a new query, but this change removes query code in ${removals.join(", ")}; if it replaces that query, record the replaced query's base timing`);
    }
  }
  return { problems, notApplicable, indexWriteBlocking, comparisons, slowdowns, production };
}

/**
 * Whether one recorded statement runs in production, the timings it lacks and its slowdowns. Other statements' gaps
 * never matter here, and a caller entry that fails its own check counts as a live caller, so it excuses no timing.
 */
export function statementTiming(statement, { workload, cost, requiredFlag, comparison, git }) {
  const { id } = statement;
  const single = value => ({ ...workload, statements: [value] });
  const advisories = [];
  const invalid = workloadProblems(single(statement), comparison, git, advisories)
    .some(problem => problem.startsWith(`${id}:`) && !advisories.includes(problem));
  const callers = Array.isArray(statement.callers) && statement.callers.length ? statement.callers : [{}];
  const checked = !invalid ? statement : { ...statement,
    ...(statement.flagGated && statement.flagOffOnly ? { flagGated: false, flagOffOnly: false } : {}),
    callers: callers.map(caller => deployTime(caller ?? {}) ? caller : { ...caller, kind: "hot", entryPoint: caller?.entryPoint?.toString() ?? "" }) };
  const { problems, slowdowns, production } = costEvidence(cost, single(checked), comparison, requiredFlag, git, advisories);
  return { production: production.has(id), untimed: problems.filter(problem => !advisories.includes(problem)), slowdowns };
}

/** Check the selected workload and report applicable measurement cells and documented omissions. */
export function checkDatabaseChange({ workload, cost, requiredFlag, comparison = null, ...input }) {
  comparison ??= classifyDatabaseChange(input);
  if (!comparison.changes.length) return { ...comparison, problems: [], costProblems: [] };
  const git = input.git ?? localGit(input.worktree);
  const advisories = [];
  const problems = workloadProblems(workload, comparison, git, advisories);
  const measurements = problems.some(problem => !advisories.includes(problem)) ? { problems: [], notApplicable: [], comparisons: [], slowdowns: [] } : costEvidence(cost, workload, comparison, requiredFlag, git, advisories);
  const reported = [...problems, ...measurements.problems];
  return { ...comparison, costProblems: measurements.problems, slowdownProblems: measurements.slowdowns, comparisons: measurements.comparisons,
    problems: [...reported, ...measurements.slowdowns, ...advisories.filter(problem => !reported.includes(problem))],
    ...(advisories.length ? { advisories } : {}),
    notApplicable: measurements.notApplicable, ...(measurements.indexWriteBlocking?.length ? { indexWriteBlocking: measurements.indexWriteBlocking } : {}),
    ...(cost?.applicability !== undefined ? { costApplicability: cost.applicability } : {}) };
}

/** Read one private database evidence file using the shared bounded, fingerprinting reader. */
export function readDatabaseEvidence(file) {
  return evidenceObject(readEvidence(file));
}

/** Screen local design plans before a query change reaches implementation. */
export function databaseDesignNeeded(text) {
  return /\b(?:raw SQL|SQL|Prisma|ORM|PostgreSQL|database|schema migration|migrations?|cron|schedule cadence|query (?:helper|service|plan)|database schema)\b/i.test(text);
}
