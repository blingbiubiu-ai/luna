import type { DrizzleDB } from "@/data";
import { AgentError, AgentStore } from "@/agents/agent-store";
import type { PluginManifest } from "./manifest";
import type { PluginRegistry, RegisteredPlugin } from "./registry";

/**
 * Plugins are a platform concept: a plugin the platform has loaded is available to every active
 * Agent. There is no per-account or per-Agent activation, configuration or secret store; whether
 * a caller may run an operation is decided by operation grants alone.
 */
export interface UsablePlugin {
  readonly manifest: PluginManifest;
  /** Opaque identity of the loaded release, published to Runners with the plugin's contributions. */
  readonly releaseRevision: string;
}

function usable(plugin: RegisteredPlugin): UsablePlugin {
  if (plugin.manifest.agentScopeVersion !== 2) throw new AgentError("plugin_scope_unsupported", 409);
  return { manifest: plugin.manifest, releaseRevision: plugin.installedRelease?.sha256 ?? `bundled:${plugin.manifest.version}` };
}

function requireActiveAgent(db: DrizzleDB, agentId: string): void {
  if (new AgentStore(db).get(agentId).status !== "active") throw new AgentError("agent_disabled", 409);
}

/** Execution-time check for one plugin: the Agent is active and the platform has the plugin loaded. */
export function requirePlatformPlugin(db: DrizzleDB, registry: PluginRegistry, agentId: string, pluginId: string): UsablePlugin {
  requireActiveAgent(db, agentId);
  const plugin = registry.getPlugin(pluginId);
  if (!plugin) throw new AgentError("plugin_not_installed", 404);
  return usable(plugin);
}

/** Every loaded plugin that supports Agent scope, in a stable order, for Runner resource publication. */
export function platformPluginResources(db: DrizzleDB, registry: PluginRegistry, agentId: string): UsablePlugin[] {
  requireActiveAgent(db, agentId);
  return registry.listPlugins()
    .filter(plugin => plugin.manifest.agentScopeVersion === 2)
    .map(usable)
    .sort((a, b) => a.manifest.id < b.manifest.id ? -1 : a.manifest.id > b.manifest.id ? 1 : 0);
}

/** Ids of the plugins the platform has loaded. */
export function platformPluginIds(registry: PluginRegistry): string[] {
  return registry.listPlugins().map(plugin => plugin.manifest.id).sort();
}
