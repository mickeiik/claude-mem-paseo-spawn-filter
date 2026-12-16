import type { Heartbeat } from "../listener";
import type { Notifier } from "../notifications";
import type { PluginDirectory } from "../plugin-dir";
import type { Registry } from "../registry";

export type ProviderSnapshotInfo = {
  sessionId: string | null;
};

export type ProviderSnapshotLookup = (
  paseo: any,
  agentId: string,
  options?: { bypassCache?: boolean },
) => Promise<{ info: ProviderSnapshotInfo | null }>;

export type ProviderAgentContext = {
  registry: Registry;
  lookupSnapshot: ProviderSnapshotLookup;
};

export type ProviderDependencies = {
  pluginDir: PluginDirectory;
  heartbeats: Map<string, Heartbeat>;
  sendPaseoNotification: Notifier["sendPaseoNotification"];
};

export type ProviderAdapter = {
  readonly id: string;
  /** Provider is known to accept launch wraps, so opens skip the capability probe. */
  readonly verifiedLaunchWrap: boolean;
  /** Called when the generic Paseo plugin directory resolves. */
  onPluginDirResolved?(dir: string): void;
  /** Called on gated opens so provider integrations can sync against the plugin directory. */
  syncForPluginDir?(): void;
  /** Synchronous companion-coverage check; true means this open needs no wrap. */
  companionCovered?(): boolean;
  /** Whether the provider companion file is present. */
  hasCompanionFile?(): boolean;
  /** Refresh-assisted companion coverage attempt. */
  tryRefreshCover?(cwd: string | null, paseo: any): Promise<boolean>;
  /** Observe an agent on create/turn hooks (for provider-specific session mapping). */
  observeAgent?(agent: any, paseo: any, context: ProviderAgentContext): void;
  cleanup(): Promise<void>;
};

export type ProviderRegistry = {
  get(provider: unknown): ProviderAdapter | undefined;
  observeAgent(agent: any, paseo: any, context: ProviderAgentContext): void;
  syncForPluginDir(): void;
  cleanup(): Promise<void>;
};
