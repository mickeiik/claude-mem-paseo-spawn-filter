import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const HOST_MODULES = [
  "@getpaseo/client/internal/daemon-client",
  "@getpaseo/server/daemon-control",
  "ws",
] as const;
const LOCAL_CREDENTIAL_RE = /^[A-Za-z0-9_-]{43}$/;

export type HostDaemon = {
  fetchAgents: (options: unknown) => Promise<{
    entries?: Array<{ agent?: Record<string, unknown> } | Record<string, unknown>>;
    pageInfo?: { nextCursor?: string | null; hasMore?: boolean } | null;
  }>;
  listPlugins?: () => Promise<Array<{ id?: string; path?: string }>>;
  close?: () => Promise<void>;
};

export type HostConnectionTarget = { url: string; socketPath?: string };

function normalizeId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Resolve a daemon listen/owner endpoint to a WebSocket URL (unix sockets use ws+unix). */
export function websocketTarget(value: unknown): HostConnectionTarget | null {
  const spec = normalizeId(value);
  if (!spec) return null;
  if (spec.startsWith("unix://")) {
    const socketPath = normalizeId(spec.slice("unix://".length));
    return socketPath ? { url: `ws+unix://${socketPath}:/ws`, socketPath } : null;
  }
  if (spec.startsWith("pipe://")) {
    const pipePath = normalizeId(spec.slice("pipe://".length));
    return pipePath ? { url: `ws+unix://${pipePath}:/ws` } : null;
  }
  if (spec.startsWith("\\\\.\\pipe\\") || spec.startsWith("/")) {
    return { url: `ws+unix://${spec}:/ws`, socketPath: spec };
  }
  if (/^[^/\s]+:\d+$/.test(spec)) return { url: `ws://${spec}/ws` };
  return null;
}

async function readLegacyCredentialFile(home: string): Promise<string | null> {
  try {
    const token = (await readFile(join(home, "local-credential"), "utf8")).trim();
    return LOCAL_CREDENTIAL_RE.test(token) ? token : null;
  } catch {
    return null;
  }
}

export type HostConnection = {
  target: HostConnectionTarget;
  legacyCredential: string | null;
};

/**
 * Pick the daemon connection target and credential from a daemon instance.
 * Paseo 0.22+ exposes a same-user owner socket (`ownerEndpoint`) that carries
 * local authority without a credential. Older daemons use the listen address
 * plus a local credential helper/file; keep that path working too.
 */
export async function resolveHostConnection(options: {
  home: string;
  instance?: { ownerEndpoint?: unknown; listen?: unknown } | null;
  control?: { readLocalCredentialForTarget?: (home: string, listen: string) => unknown };
}): Promise<HostConnection | null> {
  const ownerEndpoint = normalizeId(options.instance?.ownerEndpoint);
  const listen = normalizeId(options.instance?.listen);
  const target = websocketTarget(ownerEndpoint ?? listen);
  if (!target) return null;
  let legacyCredential: string | null = null;
  if (!ownerEndpoint && listen) {
    if (typeof options.control?.readLocalCredentialForTarget === "function") {
      try {
        legacyCredential =
          normalizeId(await options.control.readLocalCredentialForTarget(options.home, listen)) ??
          null;
      } catch {
        legacyCredential = null;
      }
    }
    if (!legacyCredential) legacyCredential = await readLegacyCredentialFile(options.home);
  }
  return { target, legacyCredential };
}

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
      typeof control?.readDaemonInstance !== "function"
    ) {
      return null;
    }
    const home: string = process.env.PASEO_HOME || control.resolvePaseoHome(process.env);
    const instance = await control.readDaemonInstance(home);
    const connection = await resolveHostConnection({ home, instance, control });
    if (!connection) return null;
    const WebSocket = ws?.default ?? ws?.WebSocket;
    if (typeof WebSocket !== "function") return null;
    const { target, legacyCredential } = connection;
    const client = new DaemonClientCtor({
      url: target.url,
      clientId: "cid_claude_mem_paseo_gate",
      clientType: "cli",
      connectTimeoutMs: 5_000,
      webSocketFactory: (url: string, config?: { headers?: Record<string, string>; protocols?: string | string[] }) =>
        new WebSocket(url, config?.protocols, { headers: config?.headers }),
      reconnect: { enabled: false },
      ...(legacyCredential
        ? {
            legacyLocalCredential: legacyCredential,
            // Older @getpaseo/client builds used a credential callback instead.
            localCredential: () => legacyCredential ?? undefined,
          }
        : {}),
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
