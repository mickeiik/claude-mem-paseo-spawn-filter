import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// claude-mem Paseo gate — phase 2.
//
// Goal (see HANDOFF.md): stop Paseo agents that were *spawned by another agent*
// (or background helpers) from being counted by claude-mem, while keeping
// agents the user launched themselves and interactive OpenCode sessions.
//
// Mechanism: `agent.open.before` returns a launch wrap + env
// (CLAUDE_MEM_WORKER_URL -> a loopback discard listener this plugin runs) for
// gated opens. OpenCode starts a dedicated server for wrapped sessions whose
// process env carries that URL, so the claude-mem client inside prefers the
// discard listener over its settings.json worker URL: capture succeeds
// silently (200 {}) and nothing reaches CT 124.
//
// Rollout: GATE_MODE starts at "log-only" (classification only, request
// unchanged); flip to "enabled" only after live log-only verification.
//
// Verified live on Paseo 0.21.3 (2026-12-15 spike + phase 2):
// - agent.create.after / agent.turn.* payloads carry agent.parentAgentId
//   (null for user-launched roots, the spawning agent's id for spawns).
// - agent.open.before fires BEFORE create.after for a new agent, and its
//   request carries labels (including "paseo.parent-agent-id" for spawns)
//   but no top-level parentAgentId field.
// - Seeding uses the internal DaemonClient (feature-detected, like
//   better-paseo) because public snapshots lack the direct parentAgentId
//   field; snapshots do carry labels["paseo.parent-agent-id"].
// - opencode provider supports launchWrap; a wrapped session gets a dedicated
//   server started with the final hook env.

const TAG = "[claude-mem-paseo-spawn-filter]";
const PLUGIN_ID = "claude-mem-paseo-spawn-filter";
const PARENT_LABEL = "paseo.parent-agent-id";
const DISCARD_HOST = "127.0.0.1";
const DISCARD_PORT = 37999;
const GATE_MODE: "log-only" | "enabled" = "enabled";

const SNAPSHOT_TIMEOUT_MS = 500;
const SNAPSHOT_HIT_TTL_MS = 60_000;
const SNAPSHOT_MISS_TTL_MS = 5_000;
const SNAPSHOT_CACHE_LIMIT = 500;
const PLUGIN_DIR_WAIT_MS = 300;
const REGISTRY_LIMIT = 2000;
const SEED_PAGE_LIMIT = 200;
const SEED_MAX_PAGES = 100;
const HOST_MODULES = [
  "@getpaseo/client/internal/daemon-client",
  "@getpaseo/server/daemon-control",
  "ws",
] as const;

function log(label: string, obj: unknown) {
  try {
    console.log(`${TAG} ${label}`, JSON.stringify(obj));
  } catch {
    console.log(`${TAG} ${label}`, "{}");
  }
}

function short(value: unknown, limit = 90): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parentFromLabels(labels: unknown): string | null {
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) return null;
  return normalizeId((labels as Record<string, unknown>)[PARENT_LABEL]);
}

function usableLabels(labels: unknown): labels is Record<string, unknown> {
  return Boolean(labels) && typeof labels === "object" && !Array.isArray(labels);
}

function pluginDataDir(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", PLUGIN_ID);
}

type RegistryEntry = {
  parentAgentId: string | null;
  background: boolean;
  seenAt: string;
  source: "event" | "persisted" | "seed";
};

function createRegistry(dataDir: string) {
  const filePath = join(dataDir, "registry.json");
  const agents = new Map<string, RegistryEntry>();
  let writeChain: Promise<void> = Promise.resolve();

  function load() {
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as { agents?: unknown };
      const items = Array.isArray(parsed?.agents) ? parsed.agents : [];
      for (const item of items as Array<Record<string, unknown>>) {
        const id = normalizeId(item?.id);
        if (!id) continue;
        agents.set(id, {
          parentAgentId: normalizeId(item?.parentAgentId),
          background: item?.background === true,
          seenAt: typeof item?.seenAt === "string" ? item.seenAt : new Date(0).toISOString(),
          source: "persisted",
        });
      }
      log("registry.loaded", { path: filePath, count: agents.size });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        log("registry.loaded", { path: filePath, count: 0 });
      } else {
        log("registry.load_failed", { path: filePath, error: errorText(error) });
      }
    }
  }

  function persist(): Promise<void> {
    const snapshot = [...agents.entries()]
      .sort((left, right) => left[1].seenAt.localeCompare(right[1].seenAt))
      .slice(-REGISTRY_LIMIT)
      .map(([id, entry]) => ({
        id,
        parentAgentId: entry.parentAgentId,
        background: entry.background,
        seenAt: entry.seenAt,
      }));
    const run = writeChain.then(async () => {
      await mkdir(dirname(filePath), { recursive: true });
      const temp = `${filePath}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify({ version: 1, agents: snapshot }));
      await rename(temp, filePath);
    });
    writeChain = run.catch((error) => {
      log("registry.write_failed", { path: filePath, error: errorText(error) });
    });
    return run;
  }

  function recordEvent(id: string, parentAgentId: string | null, background: boolean): boolean {
    if (!id) return false;
    const previous = agents.get(id);
    if (previous && previous.parentAgentId === parentAgentId && previous.background === background) {
      // Keep event knowledge authoritative over a later seed.
      previous.source = "event";
      return false;
    }
    agents.set(id, {
      parentAgentId,
      background,
      seenAt: new Date().toISOString(),
      source: "event",
    });
    return true;
  }

  function mergeSeed(items: Array<{ id: string; parentAgentId: string | null; background: boolean; seenAt: string }>) {
    let changed = false;
    for (const item of items) {
      if (!item.id) continue;
      const previous = agents.get(item.id);
      if (previous?.source === "event") continue;
      if (!previous || previous.parentAgentId !== item.parentAgentId || previous.background !== item.background) {
        agents.set(item.id, {
          parentAgentId: item.parentAgentId,
          background: item.background,
          seenAt: item.seenAt,
          source: "seed",
        });
        changed = true;
      } else {
        previous.source = "seed";
      }
    }
    if (changed) void persist().catch(() => {});
    return changed;
  }

  load();
  return {
    get: (id: string) => agents.get(id),
    recordEvent,
    mergeSeed,
    persist: () => void persist().catch(() => {}),
    size: () => agents.size,
  };
}

type HostDaemon = {
  fetchAgents: (options: unknown) => Promise<{
    entries?: Array<{ agent?: Record<string, unknown> } | Record<string, unknown>>;
    pageInfo?: { nextCursor?: string | null; hasMore?: boolean } | null;
  }>;
  listPlugins?: () => Promise<Array<{ id?: string; path?: string }>>;
  close?: () => Promise<void>;
};

/** A short-lived client of this host's daemon built from the daemon's own packages (feature-detected). */
async function connectHostDaemon(): Promise<HostDaemon | null> {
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

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ kind: "value"; value: T } | { kind: "timeout" } | { kind: "error"; error: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ kind: "timeout" });
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ kind: "value", value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ kind: "error", error: errorText(error) });
      },
    );
  });
}

function logSnapshotShape(source: "seed" | "refresh", snapshot: Record<string, unknown>, agentId?: string) {
  if (snapshotShapeLogged) return;
  snapshotShapeLogged = true;
  const labels = snapshot.labels && typeof snapshot.labels === "object" ? (snapshot.labels as Record<string, unknown>) : {};
  log("snapshot.shape", {
    source,
    agentId: agentId ?? null,
    keys: Object.keys(snapshot),
    labelKeys: Object.keys(labels),
    hasDirectParentAgentId: "parentAgentId" in snapshot,
    hasParentLabel: typeof labels[PARENT_LABEL] === "string",
    background: snapshot.background === true,
    archived: Boolean(snapshot.archivedAt),
  });
}

let snapshotShapeLogged = false;

export default function contribute(server: PluginServerContext) {
  const dataDir = pluginDataDir();
  const registry = createRegistry(dataDir);

  // --- Loopback discard listener -------------------------------------------------
  const discardState = { ready: false, hits: 0, lastError: null as string | null };
  let discardServer: Server | null = null;
  try {
    discardServer = createServer((req, res) => {
      try {
        req.resume();
        discardState.hits += 1;
        if (discardState.hits <= 20 || discardState.hits % 100 === 0) {
          log("discard.hit", { method: req.method ?? null, path: req.url ?? null, hits: discardState.hits });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      } catch {
        try {
          res.destroy();
        } catch {
          // ignore
        }
      }
    });
    discardServer.on("error", (error) => {
      discardState.ready = false;
      discardState.lastError = errorText(error);
      log("discard.error", { host: DISCARD_HOST, port: DISCARD_PORT, error: discardState.lastError });
    });
    discardServer.listen(DISCARD_PORT, DISCARD_HOST, () => {
      discardState.ready = true;
      log("discard.listening", { url: `http://${DISCARD_HOST}:${DISCARD_PORT}` });
    });
  } catch (error) {
    discardState.lastError = errorText(error);
    log("discard.error", { host: DISCARD_HOST, port: DISCARD_PORT, error: discardState.lastError });
  }

  // --- Plugin directory resolution (for wrapper.sh) ------------------------------
  let pluginDir: string | null = null;
  let pluginDirInFlight: Promise<string | null> | null = null;

  function resolvePluginDir(): Promise<string | null> {
    if (pluginDir) return Promise.resolve(pluginDir);
    if (pluginDirInFlight) return pluginDirInFlight;
    pluginDirInFlight = (async () => {
      const daemon = await connectHostDaemon();
      if (!daemon) {
        log("plugin.dir.unavailable", { reason: "host daemon client unavailable" });
        return null;
      }
      try {
        if (typeof daemon.listPlugins !== "function") {
          log("plugin.dir.unavailable", { reason: "listPlugins not exposed" });
          return null;
        }
        const plugins = await daemon.listPlugins();
        const self = Array.isArray(plugins) ? plugins.find((item) => item?.id === PLUGIN_ID) : null;
        const found = normalizeId(self?.path);
        if (!found) {
          log("plugin.dir.missing", {
            ids: Array.isArray(plugins) ? plugins.map((item) => item?.id ?? null) : [],
          });
          return null;
        }
        pluginDir = found;
        log("plugin.dir.resolved", { path: pluginDir, wrapper: join(pluginDir, "wrapper.sh") });
        return pluginDir;
      } catch (error) {
        log("plugin.dir.failed", { error: errorText(error) });
        return null;
      } finally {
        await daemon.close?.().catch(() => {});
      }
    })().finally(() => {
      pluginDirInFlight = null;
    });
    return pluginDirInFlight;
  }

  // Start resolving the plugin directory at load so open.before rarely waits.
  void resolvePluginDir().catch(() => {});

  // --- Registry seeding at first hook --------------------------------------------
  let seedPromise: Promise<void> | null = null;

  function ensureSeeded(): Promise<void> {
    if (seedPromise) return seedPromise;
    seedPromise = (async () => {
      const daemon = await connectHostDaemon();
      if (!daemon) {
        log("seed.unavailable", { reason: "host daemon client unavailable", mode: "events-only" });
        return;
      }
      try {
        const rows: Array<{ id: string; parentAgentId: string | null; background: boolean; seenAt: string }> = [];
        let cursor: string | undefined;
        for (let page = 0; page < SEED_MAX_PAGES; page += 1) {
          const result = await daemon.fetchAgents({
            filter: { includeBackground: true, includeArchived: true },
            page: { limit: SEED_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
          });
          const entries = Array.isArray(result?.entries) ? result.entries : [];
          for (const entry of entries) {
            const agent = ((entry as any)?.agent ?? entry) as Record<string, unknown> | null;
            if (!agent || typeof agent.id !== "string") continue;
            if (!snapshotShapeLogged) logSnapshotShape("seed", agent, agent.id);
            rows.push({
              id: agent.id,
              parentAgentId: normalizeId(agent.parentAgentId) ?? parentFromLabels(agent.labels),
              background: agent.background === true,
              seenAt: typeof agent.updatedAt === "string" ? agent.updatedAt : new Date().toISOString(),
            });
          }
          const next =
            result?.pageInfo?.hasMore === false ? null : normalizeId(result?.pageInfo?.nextCursor);
          if (!next) break;
          cursor = next;
        }
        const changed = registry.mergeSeed(rows);
        log("seed.done", {
          fetched: rows.length,
          changed,
          withParent: rows.filter((row) => row.parentAgentId !== null).length,
          background: rows.filter((row) => row.background).length,
          registrySize: registry.size(),
        });
      } catch (error) {
        log("seed.failed", { error: errorText(error), mode: "events-only" });
      } finally {
        await daemon.close?.().catch(() => {});
      }
    })();
    return seedPromise;
  }

  // --- Snapshot fallback (bounded + cached) --------------------------------------
  type SnapshotInfo = { parentAgentId: string | null; background: boolean };
  type SnapshotState = "hit" | "miss" | "timeout" | "error" | "cached" | "unavailable";
  const snapshotCache = new Map<string, { info: SnapshotInfo | null; expiresAt: number }>();

  async function lookupSnapshot(
    paseo: any,
    agentId: string,
  ): Promise<{ info: SnapshotInfo | null; state: SnapshotState; error?: string }> {
    const now = Date.now();
    const cached = snapshotCache.get(agentId);
    if (cached && cached.expiresAt > now) {
      return { info: cached.info, state: cached.info ? "cached" : "miss" };
    }
    try {
      const ref = paseo?.agents?.ref?.(agentId);
      if (!ref || typeof ref.refresh !== "function") {
        return { info: null, state: "unavailable" };
      }
      const result = await withTimeout(
        Promise.resolve().then(() => ref.refresh()),
        SNAPSHOT_TIMEOUT_MS,
      );
      if (result.kind === "timeout") {
        snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS });
        return { info: null, state: "timeout" };
      }
      if (result.kind === "error") {
        snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS });
        return { info: null, state: "error", error: result.error };
      }
      const snapshot = (result.value as any)?.agent ?? null;
      if (!snapshot || typeof snapshot !== "object") {
        snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS });
        return { info: null, state: "miss" };
      }
      logSnapshotShape("refresh", snapshot as Record<string, unknown>, agentId);
      const info: SnapshotInfo = {
        parentAgentId:
          normalizeId((snapshot as any).parentAgentId) ?? parentFromLabels((snapshot as any).labels),
        background: (snapshot as any).background === true,
      };
      snapshotCache.set(agentId, { info, expiresAt: now + SNAPSHOT_HIT_TTL_MS });
      while (snapshotCache.size > SNAPSHOT_CACHE_LIMIT) {
        const oldest = snapshotCache.keys().next().value as string | undefined;
        if (!oldest) break;
        snapshotCache.delete(oldest);
      }
      return { info, state: "hit" };
    } catch (error) {
      snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS });
      return { info: null, state: "error", error: errorText(error) };
    }
  }

  // --- Live agent updates (keeps registry fresh on detach / label changes) -------
  let updatesStarted = false;

  function applyAgentUpdate(message: any) {
    try {
      if (message?.type !== "agent_update" || !message.payload) return;
      const payload = message.payload;
      if (payload.kind !== "upsert" || !payload.agent) return;
      const agent = payload.agent;
      if (!agent || typeof agent.id !== "string") return;
      const parentAgentId = normalizeId(agent.parentAgentId) ?? parentFromLabels(agent.labels);
      const background = agent.background === true;
      const previous = registry.get(agent.id);
      const changed = registry.recordEvent(agent.id, parentAgentId, background);
      if (!changed) return;
      if (previous && previous.parentAgentId !== null && parentAgentId === null) {
        log("agent.detached", {
          agentId: agent.id,
          previousParentAgentId: previous.parentAgentId,
          background,
        });
      }
      registry.persist();
    } catch (error) {
      log("updates.apply_error", { error: errorText(error) });
    }
  }

  function ensureAgentUpdates(paseo: any) {
    if (updatesStarted || typeof paseo?.agents?.list !== "function") return;
    updatesStarted = true;
    void Promise.resolve()
      .then(() =>
        paseo.agents.list({
          filter: { includeBackground: true },
          page: { limit: 1 },
          subscribe: {},
        }),
      )
      .then((result: any) => {
        const subscription = result?.subscription;
        if (!subscription || typeof subscription.subscribe !== "function") {
          log("updates.unavailable", { reason: "no subscription" });
          return;
        }
        subscription.subscribe({
          snapshot: () => {},
          update: (message: any) => applyAgentUpdate(message),
          error: (error: any) => log("updates.error", { error: errorText(error) }),
        });
      })
      .catch((error: any) => {
        log("updates.failed", { error: errorText(error) });
      });
  }

  // --- Hook logic ----------------------------------------------------------------
  function recordAgent(agent: any) {
    try {
      if (!agent || typeof agent.id !== "string") return;
      const parentAgentId = normalizeId(agent.parentAgentId) ?? parentFromLabels(agent.labels);
      const background = agent.background === true;
      const previous = registry.get(agent.id);
      const changed = registry.recordEvent(agent.id, parentAgentId, background);
      if (changed) {
        if (previous && previous.parentAgentId !== null && parentAgentId === null) {
          log("agent.detached", {
            agentId: agent.id,
            previousParentAgentId: previous.parentAgentId,
            background,
          });
        }
        registry.persist();
      }
    } catch (error) {
      log("registry.record_failed", { error: errorText(error) });
    }
  }

  async function classifyOpen(request: any, paseo: any) {
    const agentId = typeof request?.agentId === "string" ? request.agentId : "";
    const labelsUsable = usableLabels(request?.labels);
    const labelParent = parentFromLabels(request?.labels);
    const labelBackground = request?.background === true;
    const entry = agentId ? registry.get(agentId) : undefined;

    let parentAgentId: string | null = null;
    let background = false;
    const source: string[] = [];
    let known = false;
    let snapshotUsed = false;
    let snapshotState: SnapshotState | null = null;
    let inferredRootFromLabels = false;
    let registryUpdated = false;

    if (labelsUsable) {
      // Paseo 0.21.3 sends the agent's current labels here; a cleared parent
      // label (detach) means the agent is now independent even if the stored
      // registry still remembers its old parent.
      parentAgentId = labelParent;
      background = labelBackground || entry?.background === true;
      known = true;
      inferredRootFromLabels = labelParent === null;
      source.push(labelParent !== null ? "labels" : "labels.absent-parent");
      if (labelBackground) source.push("labels.background");
      if (entry && entry.background === true && !labelBackground) source.push("registry.background");
      if (agentId) {
        const previousParentAgentId = entry?.parentAgentId ?? null;
        registryUpdated = registry.recordEvent(agentId, parentAgentId, background);
        if (registryUpdated) {
          if (previousParentAgentId !== null && parentAgentId === null) {
            log("agent.detached", {
              agentId,
              previousParentAgentId,
              background,
              source: "open.before",
            });
          }
          registry.persist();
        }
      }
    } else if (entry) {
      parentAgentId = entry.parentAgentId;
      background = entry.background;
      known = true;
      source.push("registry");
    } else if (agentId) {
      snapshotUsed = true;
      const snap = await lookupSnapshot(paseo, agentId);
      snapshotState = snap.state;
      if (snap.info) {
        parentAgentId = snap.info.parentAgentId;
        background = snap.info.background;
        known = true;
        source.push("snapshot");
        if (agentId) {
          registryUpdated = registry.recordEvent(agentId, parentAgentId, background);
          if (registryUpdated) registry.persist();
        }
      } else {
        source.push(`snapshot.${snap.state}`);
      }
    }

    if (entry?.background === true) background = true;

    parentAgentId = normalizeId(parentAgentId);
    background = background === true;
    const wouldGate = parentAgentId !== null || background;
    const classification = parentAgentId !== null ? "spawned" : background ? "background" : known ? "root" : "unknown";
    const base = {
      agentId,
      provider: request?.provider ?? null,
      cwd: request?.cwd ?? null,
      openReason: request?.reason ?? null,
      purpose: request?.purpose ?? null,
      title: short(request?.title, 70),
      classification,
      decision: wouldGate ? "would-gate" : "keep",
      source,
      parentAgentId,
      background,
      labelParent,
      labelBackground,
      registryEntry: entry
        ? { parentAgentId: entry.parentAgentId, background: entry.background, source: entry.source }
        : null,
      registryUpdated,
      snapshotUsed,
      snapshotState,
      inferredRootFromLabels,
      mode: GATE_MODE,
    };

    if (!wouldGate) {
      log("open.classify", { ...base, action: "unchanged" });
      return request;
    }

    if (GATE_MODE !== "enabled") {
      log("open.classify", { ...base, action: "log-only" });
      return request;
    }

    if (!discardState.ready || !discardServer) {
      log("open.classify", {
        ...base,
        action: "unchanged",
        skipReason: "discard-not-listening",
        discardError: discardState.lastError,
      });
      return request;
    }

    let dir = pluginDir;
    if (!dir) {
      const resolved = await withTimeout(resolvePluginDir(), PLUGIN_DIR_WAIT_MS);
      if (resolved.kind === "value") dir = resolved.value;
    }
    if (!dir) {
      log("open.classify", { ...base, action: "unchanged", skipReason: "plugin-dir-unavailable" });
      return request;
    }

    const wrapperPath = join(dir, "wrapper.sh");
    const discardUrl = `http://${DISCARD_HOST}:${DISCARD_PORT}`;
    log("open.classify", { ...base, action: "wrap+env", wrapperPath, discardUrl });
    log("gate.applied", {
      agentId,
      classification,
      parentAgentId,
      background,
      wrapperPath,
      discardUrl,
      envKey: "CLAUDE_MEM_WORKER_URL",
    });
    return {
      ...request,
      wrap: [wrapperPath] as const,
      env: { ...(request?.env ?? {}), CLAUDE_MEM_WORKER_URL: discardUrl },
    };
  }

  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    try {
      log("create.after", {
        id: agent.id,
        parentAgentId: agent.parentAgentId,
        provider: agent.provider,
        cwd: agent.cwd,
        title: short(agent.title, 70),
        background: agent.background,
        workspaceId: agent.workspaceId,
      });
      recordAgent(agent);
    } catch (error) {
      log("create.after.error", { error: errorText(error) });
    }
    ensureAgentUpdates(paseo);
    void ensureSeeded();
  });

  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    try {
      ensureAgentUpdates(paseo);
      void ensureSeeded();
      log("open.before", {
        agentId: request.agentId,
        provider: request.provider,
        cwd: request.cwd,
        reason: request.reason,
        purpose: request.purpose,
        title: short(request.title, 70),
        background: request.background,
        labels: request.labels,
        capabilities: request.capabilities,
        envKeys: Object.keys(request.env ?? {}),
      });
      return await classifyOpen(request, paseo);
    } catch (error) {
      log("open.before.error", { agentId: request?.agentId ?? null, error: errorText(error) });
      return request;
    }
  });

  server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    try {
      log("turn.before", { id: agent.id, parentAgentId: agent.parentAgentId, turnId });
      recordAgent(agent);
    } catch (error) {
      log("turn.before.error", { error: errorText(error) });
    }
    ensureAgentUpdates(paseo);
    void ensureSeeded();
  });

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }) => {
    try {
      log("turn.after", { id: agent.id, parentAgentId: agent.parentAgentId, turnId, outcome: outcome.kind });
      recordAgent(agent);
    } catch (error) {
      log("turn.after.error", { error: errorText(error) });
    }
  });

  server.addHook("agent.close.after", async ({ agent }) => {
    try {
      log("close.after", { id: agent.id, parentAgentId: agent.parentAgentId });
      recordAgent(agent);
    } catch (error) {
      log("close.after.error", { error: errorText(error) });
    }
  });

  server.addHook("agent.archive.after", async ({ agent, archivedAt }) => {
    try {
      log("archive.after", { id: agent.id, parentAgentId: agent.parentAgentId, archivedAt });
      recordAgent(agent);
    } catch (error) {
      log("archive.after.error", { error: errorText(error) });
    }
  });

  return () => {
    try {
      discardServer?.close();
      (discardServer as any)?.closeAllConnections?.();
    } catch (error) {
      log("discard.close_failed", { error: errorText(error) });
    }
  };
}
