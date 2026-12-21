import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finalizeLocalEval, verifyLocalEvalHash } from "./eval-collector.ts";
import type { EvalRuntimeRecord, LocalEvalResult } from "./eval-collector.ts";
import type { EvalRuntime } from "./eval-policy.ts";

interface CheckpointCases {
  pluginSha: string;
  runtime: EvalRuntime;
  ids: string[];
  cliVersion: string;
}

/** Store completed case verdicts and their suite metrics as one atomic, validated group. */
export function nightlyCaseCheckpoint(root: string | undefined, scope: CheckpointCases) {
  const ids = [...scope.ids].sort();
  const key = createHash("sha256").update(JSON.stringify({ ...scope, ids })).digest("hex");
  const path = root === undefined ? undefined : join(root, `${key}.json`);
  return {
    read(): EvalRuntimeRecord | undefined {
      if (!path || !existsSync(path)) return undefined;
      const result = JSON.parse(readFileSync(path, "utf8")) as LocalEvalResult;
      verifyLocalEvalHash(result);
      const record = result.runtimes[0];
      if (result.schemaVersion !== 1 || result.pluginSha !== scope.pluginSha ||
          result.deterministicOnly || result.runtimes.length !== 1 ||
          JSON.stringify(result.selectedCases) !== JSON.stringify(ids) ||
          record?.runtime !== scope.runtime || record.invalidReason !== null ||
          record.result?.cliVersion !== scope.cliVersion) throw new Error("eval-nightly-checkpoint-invalid");
      finalizeLocalEval(result);
      return record;
    },
    save(record: EvalRuntimeRecord): void {
      if (!path || !root || record.invalidReason || !record.result) return;
      const result = finalizeLocalEval({ pluginSha: scope.pluginSha,
        createdAt: new Date().toISOString(), wallMs: record.result.wallMs,
        deterministicOnly: false, selectedCases: ids, runtimes: [record] });
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify(result), { flag: "wx", mode: 0o600, flush: true });
        renameSync(temporary, path);
      } finally {
        rmSync(temporary, { force: true });
      }
    },
  };
}
