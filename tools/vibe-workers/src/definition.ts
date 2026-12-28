import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { agentFrontmatter } from "../../../plugins/vibe/lib/vibe/scripts/agent-frontmatter.mjs";
import { z } from "zod";
import { capabilitiesSchema, type Capability } from "./contracts.js";
import { isVibePlugin } from "../../../plugins/vibe/shared/plugin-roots.mjs";
import { readPluginManifest } from "./plugin-root.js";

const metadataSchema = z.object({ name: z.string(), description: z.string().min(1),
  model: z.string().min(1), tools: z.union([z.string(), z.array(z.string())]),
  skills: z.union([z.string(), z.array(z.string())]).optional(),
}).passthrough();
const builtins = new Set(["Read", "Write", "Edit", "Grep", "Glob", "Bash", "Skill", "WebSearch", "WebFetch",
  "SendMessage", "Agent"]);

/** Reads the canonical own-plugin agent once, preserving its prompt, model and declared built-ins. */
export function readDefinition(agentRoot: string, agentName: string, capabilityInput: Capability[]) {
  if (!/^vibe-[a-z0-9-]+$/.test(agentName)) throw new Error("Only own-plugin vibe agents are supported");
  const root = realpathSync(agentRoot);
  const file = realpathSync(join(root, "agents", `${agentName}.md`));
  if (file !== join(root, "agents", `${agentName}.md`)) throw new Error("Agent escapes its owning plugin");
  const manifest = z.object({ name: z.string().refine(isVibePlugin, "not a vibe plugin"), version: z.string().regex(/^\d+\.\d+\.\d+$/).optional() }).passthrough().parse(
    readPluginManifest(root),
  );
  const source = readFileSync(file, "utf8");
  const { metadata: fields, prompt } = agentFrontmatter(source);
  const metadata = metadataSchema.parse(fields);
  if (metadata.name !== agentName) throw new Error("Agent name does not match canonical file");
  const tools = asList(metadata.tools);
  // Native Claude can discover MCP tools. Managed workers receive the parent's explicit capabilities instead.
  const nativeTool = (tool: string) => tool === "ToolSearch" || /^mcp__[\w-]+__\*$/.test(tool);
  if (tools.some((tool) => !builtins.has(tool) && !nativeTool(tool))) throw new Error("Unrecognized canonical built-in tool");
  const capabilities = capabilitiesSchema.parse(capabilityInput).sort((a, b) => a.name.localeCompare(b.name));
  const digest = createHash("sha256").update(source).update(JSON.stringify(capabilities)).digest("hex");
  return { root, version: manifest.version, name: `${manifest.name}:${agentName}`, metadata, prompt, tools: tools.filter(tool => builtins.has(tool)),
    skills: asList(metadata.skills), binding: { agentRoot: root, agentName, digest, capabilities } };
}

function asList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : value;
}

/** The recorded definition's current digest, or null only when its file or root is absent. */
export function observeDefinitionDigest(agentRoot: string, agentName: string, capabilities: Capability[]): string | null {
  try {
    return readDefinition(agentRoot, agentName, capabilities).binding.digest;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}
