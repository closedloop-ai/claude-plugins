import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { ExpectedEvalPlugin } from "./eval-collector.ts";

/**
 * A plugin and every plugin it depends on, transitively, read from the
 * manifests under one plugins folder. Each plugin is visited once, so a
 * dependency cycle ends; a dependency the folder lacks is refused. `dir` is the
 * plugin's own folder when it is not its name: a release ships vibe from
 * plugins/vibe-closedloop.
 */
export function evalPluginClosure(pluginsRoot: string, plugin: string, dir = plugin): ExpectedEvalPlugin[] {
  const closure = new Map<string, ExpectedEvalPlugin>();
  const pending = [plugin];
  while (pending.length) {
    const name = pending.shift()!;
    if (closure.has(name)) continue;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error("eval-plugin-dependency-invalid");
    const root = join(pluginsRoot, name === plugin ? dir : name);
    const manifestFile = join(root, ".claude-plugin", "plugin.json");
    if (!existsSync(manifestFile)) throw new Error("eval-plugin-dependency-missing");
    let manifest: unknown;
    try { manifest = JSON.parse(readFileSync(manifestFile, "utf8")); }
    catch { throw new Error("eval-plugin-manifest-invalid"); }
    if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
      throw new Error("eval-plugin-manifest-invalid");
    }
    const { name: declared, version, dependencies = [] } = manifest as Record<string, unknown>;
    if (declared !== name || typeof version !== "string") throw new Error("eval-plugin-manifest-invalid");
    if (!Array.isArray(dependencies)) throw new Error("eval-plugin-dependency-invalid");
    closure.set(name, { name, version, path: realpathSync(root) });
    for (const dependency of dependencies) {
      if (typeof dependency !== "string") throw new Error("eval-plugin-dependency-invalid");
      pending.push(dependency);
    }
  }
  return [...closure.values()];
}
