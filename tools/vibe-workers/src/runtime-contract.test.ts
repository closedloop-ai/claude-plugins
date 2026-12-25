// @vibe-test-reads plugins/vibe/agents/
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assembleProviderText, sessionBinding } from "../../../plugins/vibe/lib/vibe/scripts/provider.mjs";
import { capabilitiesSchema, unsupportedCapabilities, type Capability } from "./contracts.js";
import { missingMcpTools } from "./claude-preflight.js";
import { boundDefinition, testAuthoringGranted } from "./claude-worker.js";
import { readDefinition } from "./definition.js";
import { recordModes } from "./record-context.js";
import { bundleDirectory, fixture } from "./test-fixtures.js";

const pluginRoot = resolve(bundleDirectory, "../../../..");
const graphOperation = "sync_status";
const requiredReads: Readonly<Record<string, readonly string[]>> = {
  "vibe-requirements-worker": ["get_document"],
  "vibe-ticket-worker": ["get_document"],
};
const workers = [
  "vibe-adversarial-reviewer", "vibe-backend-worker", "vibe-change-worker", "vibe-consolidated-reviewer",
  "vibe-database-reviewer", "vibe-environment-worker", "vibe-guardrails-reviewer", "vibe-handoff-summarizer", "vibe-primitive-worker", "vibe-prototype-worker",
  "vibe-requirements-worker", "vibe-setup-worker", "vibe-storybook-decomposer", "vibe-test-author", "vibe-ticket-worker",
  "vibe-verify-worker",
] as const;
const runtimes = {
  codex: (operation: string) => operation,
  claude: (operation: string) => operation.replaceAll("_", "-"),
};
const builtinFixtures = {
  claude: new Set(["Read", "Write", "Edit", "Grep", "Glob", "Bash", "Skill", "WebSearch", "WebFetch", "SendMessage", "Agent"]),
  codex: new Set(["exec_command", "apply_patch", "web.run", "send_message", "spawn_agent"]),
};
const codexBuiltin: Readonly<Record<string, string>> = {
  Read: "exec_command", Write: "apply_patch", Edit: "apply_patch", Grep: "exec_command", Glob: "exec_command",
  Bash: "exec_command", Skill: "exec_command", WebSearch: "web.run", WebFetch: "web.run",
  SendMessage: "send_message", Agent: "spawn_agent",
};

function toolName(server: string, operation: string, runtime: keyof typeof runtimes): string {
  return `mcp__${server}__${runtimes[runtime](operation)}`;
}

function capabilitiesFor(worker: typeof workers[number], runtime: keyof typeof runtimes): Capability[] {
  const capabilities: Capability[] = [{ name: toolName("closedloop-graph", graphOperation, runtime),
    service: "graph", operation: graphOperation, access: "read" }];
  for (const operation of requiredReads[worker] ?? []) capabilities.push({
    name: toolName("closedloop", operation, runtime), service: "tracker", operation, access: "read",
  });
  const writes = new Set(Object.values(recordModes()[worker] ?? {}).flat());
  for (const operation of writes) capabilities.push({
    name: toolName("closedloop", operation, runtime), service: "tracker", operation, access: "write",
  });
  return capabilities;
}

describe("vibe worker cross-runtime tool contract", () => {
  it("enumerates every worker's built-ins and resolves them in both runtime fixtures", () => {
    const agentNames = readdirSync(join(pluginRoot, "agents")).filter((name) => name.endsWith(".md"))
      .map((name) => name.slice(0, -3)).sort();
    expect(workers).toEqual(agentNames.filter((name) => !name.startsWith("vibe-seed-")).sort());
    for (const agentName of agentNames) {
      const definition = readDefinition(pluginRoot, agentName, []);
      for (const tool of definition.tools) {
        expect(builtinFixtures.claude.has(tool), `${agentName} needs unknown Claude tool ${tool}`).toBe(true);
        expect(builtinFixtures.codex.has(codexBuiltin[tool] ?? ""), `${agentName} needs unmapped Codex tool ${tool}`).toBe(true);
      }
    }
  });

  it("resolves every owned worker capability under Codex and Claude MCP naming", () => {
    for (const worker of workers) {
      for (const runtime of Object.keys(runtimes) as (keyof typeof runtimes)[]) {
        expect(capabilitiesSchema.safeParse(capabilitiesFor(worker, runtime)).success,
          `${worker} must accept ${runtime} MCP names`).toBe(true);
      }
    }
  });

  it("keeps every role's record actions with no tracker bound, each writing nothing in a tracker", () => {
    const bound = recordModes();
    const generic = recordModes(null);
    expect(Object.keys(generic)).toEqual(Object.keys(bound));
    for (const [role, actions] of Object.entries(generic)) {
      expect(Object.keys(actions), role).toEqual(Object.keys(bound[role] ?? {}));
      for (const operations of Object.values(actions)) expect(operations).toEqual([]);
    }
    expect(bound["vibe-ticket-worker"]?.handoff).toContain("upload_attachment");
  });

  it("documents every ticket-worker handoff capability the provider grant requires", () => {
    const handoff = readFileSync(resolve(pluginRoot,
      "../vibe-closedloop-provider/skills/closedloop-provider/references/handoff-skill.md"), "utf8");
    expect(recordModes(sessionBinding())["vibe-ticket-worker"]?.handoff).toContain("upload_attachment");
    expect(handoff).toMatch(/complete handoff record grant[\s\S]*upload_attachment/);
  });

  it("parses a ledger's capabilities by shape in any chat and checks a grant against the session's provider", () => {
    const write = { name: "mcp__closedloop__create_document", service: "tracker", operation: "create_document", access: "write" } as const;
    const graphRead = { name: "mcp__closedloop-graph__code_symbols", service: "graph", operation: "code_symbols", access: "read" } as const;
    expect(capabilitiesSchema.safeParse([write, graphRead]).success, "a stored ledger stays readable with no provider bound").toBe(true);
    expect(unsupportedCapabilities([write, graphRead], null).map((item) => item.name)).toEqual([write.name, graphRead.name]);
    expect(unsupportedCapabilities([write, graphRead], sessionBinding())).toEqual([]);
    expect(capabilitiesSchema.safeParse([{ ...graphRead, access: "write" }]).success, "a graph write is never a shape").toBe(false);
  });

  it("treats hyphenated and underscored operation aliases as the same granted MCP tool", () => {
    expect(missingMcpTools(["mcp__closedloop__create-document"],
      ["mcp__closedloop__create_document"])).toEqual([]);
    expect(capabilitiesSchema.safeParse([
      { name: "mcp__closedloop__get_document", service: "closedloop", operation: "get_document", access: "read" },
      { name: "mcp__closedloop__get-document", service: "closedloop", operation: "get_document", access: "read" },
    ]).success).toBe(false);
  });

  it("binds the ticket worker's exact Claude document tools", () => {
    const capabilities = capabilitiesFor("vibe-ticket-worker", "claude");
    expect(capabilities).toEqual(expect.arrayContaining([
      { name: "mcp__closedloop__create-document", service: "tracker", operation: "create_document", access: "write" },
      { name: "mcp__closedloop__update-document", service: "tracker", operation: "update_document", access: "write" },
      { name: "mcp__closedloop__create-artifact-link", service: "tracker", operation: "create_artifact_link", access: "write" },
    ]));
    expect(missingMcpTools(capabilities.map(({ name }) => name), ["mcp__closedloop__create_document"])).toEqual([]);
  });

  it("launches the test-author with proof-only edits and no ticket-branch test grant", () => {
    const value = fixture();
    try {
      const agentName = "vibe-test-author";
      const capabilities = capabilitiesFor(agentName, "claude");
      const definition = readDefinition(pluginRoot, agentName, capabilities);
      const input = { agentName, mode: "request" as const, requestId: "proof",
        worktree: value.worktree, capabilities };
      const bound = boundDefinition(definition, input);
      expect(bound.tools).toContain("Write");
      expect(bound.reader).toBe(false);
      expect(bound.agent.prompt).toContain("Write only new allowlisted proof tests in the supplied proof worktree");
      expect(bound.agent.prompt).toContain("The session worktree is read-only");
      expect(bound.agent.prompt).not.toContain("Never write or edit tests");
      expect(testAuthoringGranted(input)).toBe(false);
    } finally { value.cleanup(); }
  });

  it("loads a canonical definition from either runtime manifest", () => {
    const value = fixture();
    try {
      rmSync(join(value.agentRoot, ".codex-plugin"), { recursive: true });
      renameSync(join(value.agentRoot, ".claude-plugin"), join(value.agentRoot, ".codex-plugin"));
      expect(readDefinition(value.agentRoot, "vibe-change-worker", capabilitiesFor("vibe-change-worker", "codex")).name)
        .toBe("vibe:vibe-change-worker");
    } finally { value.cleanup(); }
  });

  it("keeps the change worker's Claude collaboration tools in its canonical definition", () => {
    const value = fixture();
    try {
      writeFileSync(join(value.agentRoot, "agents", "vibe-change-worker.md"), `---\nname: vibe-change-worker\ndescription: Fixture role\nmodel: sonnet\ntools: Read, Write, Edit, Grep, Glob, Bash, Skill, SendMessage, Agent\n---\nCanonical fixture prompt.\n`);
      expect(readDefinition(value.agentRoot, "vibe-change-worker", []).tools).toEqual(expect.arrayContaining(["SendMessage", "Agent"]));
    } finally { value.cleanup(); }
  });

  it("keeps each runtime's public vibe invocation distinct", () => {
    const skillText = ["SKILL.md", "references/vibe-harness-codex.md", "references/vibe-harness-claude.md"]
      .map((file) => readFileSync(join(pluginRoot, "skills", "vibe", file), "utf8")).join("\n");
    const templateText = readFileSync(join(pluginRoot, "skills", "fleet-orchestrator", "references", "templates.md"), "utf8");
    expect(skillText).toContain("Codex: invoke as `$vibe`");
    // The source names its own plugin, vibe-generic; the ClosedLoop build names vibe.
    expect(skillText).toContain("Claude Code: invoke as `/vibe-generic:vibe`");
    expect(templateText).toContain("A Codex writer's prompt starts with `$vibe");
    expect(templateText).toContain("Invoke vibe-generic:vibe first:");
  });
  it("uses current ClosedLoop grants after sign-in and relocates owned control captures", () => {
    // Both roles' text here is the ClosedLoop provider's, assembled into each role as it runs bound.
    const environment = assembleProviderText(readFileSync(join(pluginRoot, "agents", "vibe-environment-worker.md"), "utf8"), sessionBinding());
    const verify = assembleProviderText(readFileSync(join(pluginRoot, "agents", "vibe-verify-worker.md"), "utf8"), sessionBinding());
    expect(environment).toContain("statusShown.closedloop");
    expect(environment).toContain("currently loaded ClosedLoop tool");
    expect(verify).toContain("vibe-control-runs/");
    expect(verify).toMatch(/Leave any other session's\s+captures alone/);
    // The evidence field guide moved from the verifier's prose into the schema tool's `--example` output.
    const guide = execFileSync(process.execPath, [join(pluginRoot, "skills", "handoff", "scripts", "pr-evidence-schema.mjs"), "--example"], { encoding: "utf8" });
    expect(verify).toContain("pr-evidence-schema.mjs --example");
    expect(guide).toMatch(/`testSelection` is an\s+array/);
    expect(verify).toContain("pr-evidence-schema.mjs --file");
    expect(guide).toContain("status: \"passed\"");
    expect(verify).toContain("e2e-capability-probe.mjs --worktree");
    expect(verify).toContain("Never set `dockerPresent: false`");
  });
  it("tells the sole writer where diff rules read the private change log", () => {
    const writer = readFileSync(join(pluginRoot, "agents", "vibe-change-worker.md"), "utf8");
    expect(writer).toContain("rev-parse --absolute-git-dir");
    expect(writer).toContain("vibe-changes.md");
    expect(writer).toContain("diff-rules.mjs");
  });
});
