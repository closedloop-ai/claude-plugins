import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Resolve a native session path against the account home, independent of harness environment overrides. */
export function nativeSessionTranscript(file, actor) {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(actor?.id ?? "") || !["codex", "claude"].includes(actor.runtime)) return null;
  const home = realpathSync(os.userInfo().homedir);
  const native = actor.runtime === "codex" ? path.join(home, ".codex", "sessions") : path.join(home, ".claude", "projects");
  const source = realpathSync(file);
  const name = path.basename(source);
  const nativeName = actor.runtime === "codex" ? name.startsWith("rollout-") && name.endsWith(`-${actor.id}.jsonl`)
    : name === `${actor.id}.jsonl`;
  return nativeName && source.startsWith(native + path.sep) ? source : null;
}
