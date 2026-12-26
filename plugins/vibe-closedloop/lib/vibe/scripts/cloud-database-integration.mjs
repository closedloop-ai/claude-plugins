import { createHash } from "node:crypto";

const INTEGRATION = /(?:^|[\s"'=])test:integration(?=$|[\s"'])|(?:^|[\s/"'=])[^\s/"']*vitest[^\s/"']*integration[^\s/"']*\.[cm]?[jt]s(?=$|[\s"'])/m;
const DATABASE_SETUP = /\b(?:test:integration:cloud|pg_virtualenv|test[-_]integration[-_]cloud\.sh)\b/;
const PATH = /^(?:[\w.-]+\/)*[\w.-]+$/;
const SUITE_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb)$/;
const digest = text => createHash("sha256").update(text).digest("hex");

function relativeFile(file) {
  return typeof file === "string" && PATH.test(file) && !file.split("/").some(part => part === "..");
}

const quote = word => "'" + word.replaceAll("'", "'\\''") + "'";

/** Compile an inline invocation around the checkout's own database lifecycle. */
export function databaseIntegrationScript(source, { run, verdict }, args, execute, witness) {
  if (typeof run !== "string" || (verdict !== undefined && typeof verdict !== "string")) return null;
  const lines = source.split("\n");
  const positions = line => lines.flatMap((text, index) => text.trim() === line ? [index] : []);
  const [testLine, ...ambiguousRuns] = positions(run);
  const [verdictLine, ...ambiguousVerdicts] = verdict === undefined ? [] : positions(verdict);
  if (testLine === undefined || ambiguousRuns.length
      || (verdict !== undefined && (verdictLine === undefined || verdictLine <= testLine || ambiguousVerdicts.length))) return null;
  const runner = run.split(" ");
  const selected = args.slice(runner.length);
  if (!runner.every((word, index) => word === args[index]) || !selected.length
      || !selected.every(file => relativeFile(file) && !file.startsWith("-") && SUITE_FILE.test(file))) return null;
  // Mutation runs replace the selected runner within the same database lifecycle.
  // Each argument is literal even if its filename or manifest contains shell syntax.
  const command = execute ? execute.map(quote).join(" ") : lines[testLine] + " " + selected.join(" ");
  // Save the test command's own exit before teardown can replace it or the shell can exit on error.
  lines[testLine] = witness
    ? `{ if ${command.trim()}; then vibe_test_exit=0; else vibe_test_exit=$?; fi; printf '%s\\n' "$vibe_test_exit" > ${quote(witness)}; (exit "$vibe_test_exit"); }`
    : command;
  if (verdictLine !== undefined) lines.splice(verdictLine, 1);
  return lines.join("\n");
}

/** Read the requested setup from the validated commit. Missing or changed setup stays advisory. */
export function databaseIntegrationSetup(setup, argv, readCommitted) {
  if (!setup || !relativeFile(setup.script) || !setup.script.endsWith(".sh")) return null;
  const { script, run, verdict } = setup;
  try {
    const source = readCommitted(script);
    const recipe = { script, run, ...(verdict === undefined ? {} : { verdict }), sha256: digest(source) };
    return databaseIntegrationScript(source, recipe, argv) === null ? null : recipe;
  } catch { return null; }
}

/** Read the same script again in the host checkout so the lane uses the pinned bytes. */
export function databaseIntegrationArgv(setup, argv, readCheckout, execute, witness) {
  try {
    const source = readCheckout(setup.script);
    if (digest(source) !== setup.sha256) return null;
    const command = databaseIntegrationScript(source, setup, argv, execute, witness);
    return command === null ? null : ["bash", ["-c", command, setup.script]];
  } catch { return null; }
}

/** Suggest the repository setup before dispatching an unwired integration lane. */
export function databaseIntegrationWarning(name, commands, { setup, requested, services } = {}) {
  if (setup || (!requested && (!commands.some(command => INTEGRATION.test(command))
      || services || commands.some(command => DATABASE_SETUP.test(command))))) return null;
  return {
    code: "CLOUD_DATABASE_SETUP_MISSING",
    found: `lane ${name} has no verified database setup`,
    suggest: "use the repository's committed cloud integration setup with databaseSetup and the selected test files",
  };
}
