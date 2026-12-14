import { isDesktopE2eLane, isWebE2eLane } from "./displayless-electron.mjs";
import { containerizedIntent } from "../../../lib/vibe/scripts/docker-disk-admission.mjs";
import { commandSegments } from "../../../hooks/command-segments.mjs";

/** Canonicalize the graph selection before it becomes either execution input or recorded evidence. */
export function parseTargetedSpecs(raw) {
  let value = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); } catch { value = raw.split(/[\n,]+/).map(item => item.trim()).filter(Boolean); }
  }
  if (!Array.isArray(value) || !value.length || value.some(item => typeof item !== "string" || !item.trim())) {
    throw new Error("--targeted-specs must be a non-empty JSON list or comma-separated list of repository-relative spec paths");
  }
  return [...new Set(value.map(item => item.trim()))].sort();
}

const SPEC = /^[\w.-]+\.spec\.[cm]?[jt]sx?$/;
const NARROWING_KEYS = ["E2E_SHARD", "DESKTOP_E2E_SHARD", "DESKTOP_E2E_SPECS", "DESKTOP_E2E_PROJECTS"];

/** Use the CI step's original command and smoke settings, substituting only its empty changed-specs input. */
export function targetedCommand(command, specs) {
  const desktop = isDesktopE2eLane(command);
  const web = isWebE2eLane(command) || containerizedIntent("sh", ["-c", command]) !== null;
  const selector = desktop ? "DESKTOP_E2E_CHANGED_SPECS" : "E2E_CHANGED_SPECS";
  const [segment, ...other] = commandSegments(command);
  const pattern = new RegExp(`(?<!\\S)${selector}=(?:''|"")(?=\\s)`, "g");
  if ((!desktop && !web) || other.length || segment?.env?.[selector] !== "" ||
      segment.words.some(word => /^--(?:grep|shard|project)(?:=|$)/.test(word)) ||
      NARROWING_KEYS.some(key => segment.env[key]) ||
      [...command.matchAll(pattern)].length !== 1) {
    throw new Error("targeted witness needs the CI E2E step with its explicit empty changed-specs selector");
  }
  const selected = specs.map(spec => {
    const parts = spec.split("/");
    const file = parts.at(-1);
    if (!parts.every(part => /^[\w.-]+$/.test(part) && part !== "." && part !== "..") || !SPEC.test(file) ||
        (desktop ? parts.length < 2 : parts.length !== 2 || parts[0] !== "e2e")) {
      throw new Error(`unsupported changed-specs path for this CI step: ${spec}`);
    }
    return desktop ? file : spec;
  });
  if (new Set(selected).size !== selected.length) throw new Error("targeted spec paths resolve to duplicate CI selector entries");
  return { command: command.replace(pattern, `${selector}='${selected.join(" ")}'`), selector, value: selected.join(" ") };
}

/** Refuse ambient selectors that can silently drop cases from the witnessed CI selection. */
export function targetedEnvironmentProblem(environment) {
  const active = NARROWING_KEYS.find(key => environment[key]);
  return active ? `targeted witness is narrowed by ${active}` : null;
}
