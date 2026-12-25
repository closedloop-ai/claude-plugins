import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import type { OriginProof, PackageOwner } from "./main-sync-contracts.js";
import { packageOwnerIdentity } from "./main-sync-package-owner.js";
import { digest } from "./main-sync-state.js";
import type { OriginFile } from "./main-sync-input-files.js";

type CapturedInputs = Pick<OriginProof, "files" | "packages"> & { producers: readonly Pick<OriginProof["producers"][number], "id" | "ownerPath" | "files">[] };

/** What one producer's outputs and installed package measured as in one checkout. */
export type MeasuredProducer = { id: string; files: readonly OriginFile[]; owner?: PackageOwner };

const MAX_PATHS_BASE64 = 24 * 1024;
const MAX_PATHS_BYTES = 4 * 1024 * 1024;
const NAMED_PATHS = 5;
const shortDigest = z.string().regex(/^[a-f0-9]{16}$/);
/** Names what differs in a refusal. The witness's combined digest alone decides whether the inputs match. */
export const expectedInputsSchema = z.object({
  producers: z.array(z.object({ id: z.string().min(1).max(128), files: z.number().int().nonnegative().max(10000),
    sha256: shortDigest, package: shortDigest.optional() }).strict()).max(16),
  paths: z.string().max(MAX_PATHS_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/).optional(),
}).strict();
export type ExpectedInputs = z.infer<typeof expectedInputsSchema>;
const pathsSchema = z.record(z.array(z.tuple([z.string().max(2048), z.string().max(8)])).max(10000));

/** The producers of a captured proof, in the shape a checkout is measured in. */
export function capturedProducers(proof: CapturedInputs): MeasuredProducer[] {
  const files = new Map(proof.files.map(file => [file.path, file]));
  return proof.producers.map(producer => {
    const owner = proof.packages.find(item => item.path === producer.ownerPath);
    return { id: producer.id, files: producer.files.flatMap(path => files.get(path) ?? []), ...(owner ? { owner } : {}) };
  });
}

/** The differences between two full measurements, with every path known. */
export function compareProducers(expected: readonly MeasuredProducer[], actual: readonly MeasuredProducer[], label: (id: string) => string) {
  return differencesFrom(expected.map(summary), new Map(expected.map(({ id, files }) => [id, fileMarks(files)])), actual, label);
}

/** `paths` adds every file name, compressed, unless the list is too large for one command line argument. */
export function expectedInputs(proof: CapturedInputs, { paths = false } = {}): ExpectedInputs {
  const captured = capturedProducers(proof);
  const names = paths && captured.length ? gzipSync(JSON.stringify(Object.fromEntries(captured.map(({ id, files }) =>
    [id, [...fileMarks(files)]])))).toString("base64") : undefined;
  return { producers: captured.map(summary), ...(names && names.length <= MAX_PATHS_BASE64 ? { paths: names } : {}) };
}

/** The differences between a request's summary and a checkout, naming paths when the request carries them. */
export function inputDifferences(expected: ExpectedInputs, actual: readonly MeasuredProducer[], label: (id: string) => string) {
  return differencesFrom(expected.producers, expectedPaths(expected), actual, label);
}

/** One sentence per missing, extra or changed producer; `label` adds its declared output roots. */
function differencesFrom(expected: ExpectedInputs["producers"], known: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined,
  actual: readonly MeasuredProducer[], label: (id: string) => string) {
  const measured = new Map(actual.map(producer => [producer.id, producer]));
  const differences = expected.flatMap(row => {
    const current = measured.get(row.id);
    const before = known?.get(row.id);
    if (!current) return [sentence("Missing", label(row.id), before ? named("missing", [...before.keys()]) : [])];
    const now = summary(current);
    if (now.sha256 === row.sha256 && now.package === row.package) return [];
    const details = now.package === row.package ? [] : ["installed package differs"];
    if (now.sha256 !== row.sha256) {
      const marks = fileMarks(current.files);
      const paths = before ? [
        ...named("missing", [...before.keys()].filter(path => !marks.has(path))),
        ...named("extra", [...marks.keys()].filter(path => !before.has(path))),
        ...named("changed", [...before].filter(([path, mark]) => marks.has(path) && marks.get(path) !== mark).map(([path]) => path)),
      ] : [];
      details.push(...(paths.length ? paths : [`outputs differ, ${current.files.length} files here and ${row.files} expected`]));
    }
    return [sentence("Changed", label(row.id), details)];
  });
  const ids = new Set(expected.map(row => row.id));
  return [...differences, ...actual.filter(producer => !ids.has(producer.id))
    .map(producer => sentence("Extra", label(producer.id), named("extra", producer.files.map(file => file.path))))];
}

function summary({ id, files, owner }: MeasuredProducer): ExpectedInputs["producers"][number] {
  const rows = files.map(file => [file.path, file.bytes, file.sha256]).sort(([left], [right]) => left! < right! ? -1 : left! > right! ? 1 : 0);
  return { id, files: files.length, sha256: digest(JSON.stringify(rows)).slice(0, 16),
    ...(owner ? { package: digest(JSON.stringify(packageOwnerIdentity(owner))).slice(0, 16) } : {}) };
}

/** Unreadable names only make the refusal less detailed; they never decide it. */
function expectedPaths({ paths }: ExpectedInputs) {
  if (!paths) return;
  try {
    const parsed = pathsSchema.parse(JSON.parse(gunzipSync(Buffer.from(paths, "base64"), { maxOutputLength: MAX_PATHS_BYTES }).toString("utf8")));
    return new Map(Object.entries(parsed).map(([id, files]) => [id, new Map(files)]));
  } catch { return; }
}

// A cloud run's log keeps about 1,500 characters of a failed command: room for two bytes per file, not for its names.
const MARK_BYTES = 2;
const MAX_MARKED_FILES = 320;
const MARKED_FILES = "EXACT-TREE-FILES";

function shortMark({ path, sha256 }: OriginFile) {
  return createHash("sha256").update(`${path}\0${sha256}`).digest().subarray(0, MARK_BYTES).toString("hex");
}

/** One line marking every file of each producer whose outputs differ, for a request that carries no names. */
export function markedFiles(expected: ExpectedInputs, actual: readonly MeasuredProducer[]) {
  if (expectedPaths(expected)) return;
  let room = MAX_MARKED_FILES;
  const rows = actual.flatMap(producer => {
    const before = expected.producers.find(({ id }) => id === producer.id);
    if (!before || before.sha256 === summary(producer).sha256 || producer.files.length > room) return [];
    room -= producer.files.length;
    return [`${producer.id}:${producer.files.length}:${Buffer.from(producer.files.map(shortMark).join(""), "hex").toString("base64url")}`];
  });
  return rows.length ? `${MARKED_FILES} ${rows.join(" ")}` : undefined;
}

/** `log` with the captured files that a cloud refusal could only count named beside the count. A cut line names nothing. */
export function nameMarkedFiles(log: string, proof: CapturedInputs) {
  const captured = new Map(capturedProducers(proof).map(({ id, files }) => [id, files]));
  let text = log;
  for (const [, rows = ""] of log.matchAll(new RegExp(`\\b${MARKED_FILES} ([^\\r\\n]+)`, "g"))) {
    for (const row of rows.split(" ")) {
      const [id = "", count, encoded = ""] = row.split(":");
      const files = captured.get(id);
      const marks = Buffer.from(encoded, "base64url").toString("hex").match(new RegExp(`.{${MARK_BYTES * 2}}`, "g")) ?? [];
      if (!files || String(marks.length) !== count) continue;
      const names = differingNames(files, marks);
      const at = `producer ${id} (`;
      text = text.split("\n").map(line => {
        const start = line.indexOf(at);
        return start === -1 ? line : line.slice(0, start) + line.slice(start)
          .replace(/outputs differ, \d+ files here and \d+ expected(?!:)/, counts => `${counts}: ${names}`);
      }).join("\n");
    }
  }
  return text;
}

function differingNames(files: readonly OriginFile[], marks: readonly string[]) {
  const known = new Set(files.map(shortMark));
  const present = new Set(marks);
  const absent = files.filter(file => !present.has(shortMark(file))).map(file => file.path);
  const unknown = marks.filter(mark => !known.has(mark)).length;
  return [...named(unknown ? "changed or missing" : "missing", absent),
    ...(unknown ? [`${unknown} of the files here ${unknown === 1 ? "matches" : "match"} no captured file`] : [])].join("; ")
    || "the names could not be told apart";
}

function fileMarks(files: readonly OriginFile[]) {
  return new Map(files.map(file => [file.path, file.sha256.slice(0, 8)]));
}

function named(kind: string, paths: readonly string[]) {
  if (!paths.length) return [];
  const more = paths.length - NAMED_PATHS;
  return [`${kind} ${paths.slice(0, NAMED_PATHS).join(", ")}${more > 0 ? ` and ${more} more` : ""}`];
}

function sentence(kind: string, producer: string, details: readonly string[]) {
  return `${kind} producer ${producer}${details.length ? `: ${details.join("; ")}` : ""}.`;
}
