import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const HOST_MODULES = [
  "@getpaseo/client/internal/daemon-client",
  "@getpaseo/server/daemon-control",
  "ws",
] as const;

export type HostDaemon = {
  fetchAgents: (options: unknown) => Promise<{
    entries?: Array<{ agent?: Record<string, unknown> } | Record<string, unknown>>;
    pageInfo?: { nextCursor?: string | null; hasMore?: boolean } | null;
  }>;
  listPlugins?: () => Promise<Array<{ id?: string; path?: string }>>;
  close?: () => Promise<void>;
};

/** A short-lived client of this host's daemon built from the daemon's own packages (feature-detected). */
export async function connectHostDaemon(): Promise<HostDaemon | null> {
  const entry = process.argv[1];
  if (!entry) return null;
  try {
    const require = createRequire(entry);
    const load = (id: string) => import(pathToFileURL(require.resolve(id)).href);
    const [clientModule, control, ws] = (await Promise.all(HOST_MODULES.map(load))) as any[];
    const DaemonClientCtor = clientModule?.DaemonClient;
    if (typeof DaemonClientCtor !== "function") return null;
    if (
      typeof control?.resolvePaseoHome !== "function" ||
      typeof control?.readDaemonInstance !== "function" ||
      typeof control?.readLocalCredentialForTarget !== "function"
    ) {
      return null;
    }
    const home: string = process.env.PASEO_HOME || control.resolvePaseoHome(process.env);
    const listen = (await control.readDaemonInstance(home))?.listen;
    if (typeof listen !== "string" || !listen.trim()) return null;
    const target = socketTarget(listen.trim());
    if (!target) return null;
    const WebSocket = ws?.default ?? ws?.WebSocket;
    if (typeof WebSocket !== "function") return null;
    const client = new DaemonClientCtor({
      url: target.url,
      clientId: "cid_claude_mem_paseo_gate",
      clientType: "cli",
      localCredential: () => control.readLocalCredentialForTarget(home, listen) ?? undefined,
      connectTimeoutMs: 5_000,
      webSocketFactory: (url: string, config?: { headers?: Record<string, string>; protocols?: string | string[] }) =>
        new WebSocket(url, config?.protocols, {
          headers: config?.headers,
          ...(target.socketPath ? { socketPath: target.socketPath } : {}),
        }),
      reconnect: { enabled: false },
    });
    try {
      await client.connect();
    } catch {
      await client.close?.().catch(() => {});
      return null;
    }
    return client as HostDaemon;
  } catch {
    return null;
  }
}

/** The daemon's `listen` as a WebSocket target: "127.0.0.1:6767" or a unix socket path. */
function socketTarget(listen: string): { url: string; socketPath?: string } | null {
  if (listen.startsWith("unix://") || listen.startsWith("/")) {
    const socketPath = listen.replace(/^unix:\/\//, "");
    return { url: `ws+unix://${socketPath}:/ws`, socketPath };
  }
  if (/^[^/\s]+:\d+$/.test(listen)) return { url: `ws://${listen}/ws` };
  return null;
}
