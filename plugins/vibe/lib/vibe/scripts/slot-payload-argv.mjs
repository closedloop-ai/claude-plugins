import { existsSync } from "node:fs";
import path from "node:path";

const base = (word) => path.basename(word ?? "");
const script = (argv, name) => ["node", "nodejs"].includes(base(argv[0])) && base(argv[1]) === name;

/** The argv one wrapper of a fleet slot starts, or null when `argv` is not such a wrapper. */
function unwrapOnce(argv) {
  if (argv[1] === "-c" && argv[3] === "fleet-verify-head") return argv.slice(5);
  // A remote slot names an installed plugin script relative to the plugin root it resolves there.
  if (argv[1] === "-c" && argv[2] === 'exec node "$remote_root/$0" "$@"') return ["node", ...argv.slice(3)];
  if (base(argv[1]) === "slot-lock.sh" && argv[2] === "--run-payload") return argv.slice(3);
  if (script(argv, "capture-command.mjs")) return argv.slice(4);
  if (script(argv, "lane-run-witness.mjs") && argv[2] === "slot-run" && argv[6]) {
    return ["sh", "-c", Buffer.from(argv[6], "base64url").toString("utf8")];
  }
  if (!script(argv, "heavy-payload.mjs")) return null;
  let payload = argv.slice(2);
  if (payload[0] === "--medium") payload = payload.slice(1);
  if (payload[0] === "--measurement") payload = payload.slice(2);
  // heavy-payload.mjs runs a single string through bash unless it names an executable.
  return payload.length === 1 && /\s/.test(payload[0]) && !existsSync(payload[0]) ? ["bash", "-c", payload[0]] : payload;
}

/**
 * The command a fleet slot was asked to run, without the wrappers fleet.sh puts in front of it (head check, capture,
 * display harness, lane witness). Use it to decide what a run is; start the wrapped argv.
 */
export function slotPayloadCommand(argv) {
  let payload = argv;
  for (let next = unwrapOnce(payload); next?.length; next = unwrapOnce(payload)) payload = next;
  return payload;
}
