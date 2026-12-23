import { describe, expect, it } from "vitest";
import { missingMcpTools } from "./claude-preflight.js";
import { capabilityOperations, unsupportedCapabilities } from "./contracts.js";
import { recordModes } from "./record-context.js";
import { PROVIDER_BINDING } from "./test-fixtures.js";

// Read registrations from symphony-alpha e38ced1fbcd3eea403a4187940c52e58633cddee,
// apps/mcp/src/tool-registrations.ts. Keep the server spellings independent of the provider manifest.
const registeredNames = [
  "search",
  "list-projects",
  "get-project",
  "list-documents",
  "get-document",
  "get-document-content",
  "get-document-comments",
  "list-document-versions",
  "get-me",
  "list-users",
  "list-artifact-links",
];

describe("ISS-14476 ClosedLoop tracker reads", () => {
  it("AC-43 resolves every declared read grant against registered server tools", () => {
    const grants = [...capabilityOperations(PROVIDER_BINDING).read].map((name) => "mcp__closedloop__" + name);
    const tools = registeredNames.map((name) => "mcp__closedloop__" + name);

    expect(grants).toContain("mcp__closedloop__list_document_versions");
    expect(grants).toContain("mcp__closedloop__list_artifact_links");
    expect(missingMcpTools(tools, grants)).toEqual([]);
    expect(missingMcpTools(tools.filter((tool) => tool !== "mcp__closedloop__get-me"), grants))
      .toEqual(["mcp__closedloop__get_me"]);
  });
});

describe("tracker writes", () => {
  it("offers every operation a role's record action grants", () => {
    const offered = capabilityOperations(PROVIDER_BINDING).record;
    const missing = Object.entries(recordModes(PROVIDER_BINDING)).flatMap(([role, actions]) =>
      Object.entries(actions).flatMap(([action, operations]) => operations.filter((name) => !offered.has(name)).map((name) => `${role} ${action}: ${name}`)));
    expect(missing).toEqual([]);
  });

  it("lets an environment worker launched for create bind the branch artifact tool", () => {
    expect(recordModes(PROVIDER_BINDING)["vibe-environment-worker"]?.create).toContain("create_branch_artifact");
    const grant = { name: "mcp__closedloop__create_branch_artifact", service: "tracker", operation: "create_branch_artifact", access: "write" };
    expect(unsupportedCapabilities([grant], PROVIDER_BINDING)).toEqual([]);
  });
});
