import { createOpenCodeProvider } from "./opencode";
import type { ProviderAdapter, ProviderDependencies, ProviderRegistry } from "./types";

export type {
  ProviderAdapter,
  ProviderAgentContext,
  ProviderDependencies,
  ProviderRegistry,
} from "./types";

// Internal adapter registry; OpenCode is the only provider implemented and
// registered. Other Paseo providers get no adapter and are left unchanged.
export function createProviderRegistry(deps: ProviderDependencies): ProviderRegistry {
  const adapters: ProviderAdapter[] = [createOpenCodeProvider(deps)];
  const byId = new Map<string, ProviderAdapter>(adapters.map((adapter) => [adapter.id, adapter]));

  deps.pluginDir.setOnResolved((dir: string) => {
    for (const adapter of adapters) adapter.onPluginDirResolved?.(dir);
  });

  return {
    get(provider: unknown) {
      return typeof provider === "string" ? byId.get(provider) : undefined;
    },
    observeAgent(agent: any, paseo: any, context) {
      const adapter = typeof agent?.provider === "string" ? byId.get(agent.provider) : undefined;
      adapter?.observeAgent?.(agent, paseo, context);
    },
    syncForPluginDir() {
      for (const adapter of adapters) adapter.syncForPluginDir?.();
    },
    async cleanup() {
      for (const adapter of adapters) {
        await adapter.cleanup();
      }
    },
  };
}
