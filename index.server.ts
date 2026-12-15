import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// claude-mem Paseo gate — phase 2.
//
// Goal: stop Paseo agents that were *spawned by another agent*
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
// For the opencode provider, a companion OpenCode plugin (companion/,
// auto-installed into the OpenCode plugins dir on load) suppresses capture
// in-process on the shared server — verdicts by session id from the
// loopback listener, backed by the agentId -> sessionId mapping learned
// from snapshots. While coverage is unproven (companion just installed, no
// prompt has hot-loaded it yet), the wrap+env fallback above remains in
// force. Tested on Paseo 0.21.3 / OpenCode 2.5.1: servers reload plugins at
// prompt time without a restart; upstream does not promise restart-free
// loading and OpenCode docs note unwatched local dependencies may need a
// restart. Non-opencode providers use wrap+env only when launchWrap support
// is confirmed; otherwise opens fail open unchanged.
//
// Verified live on Paseo 0.21.3 (2026-12-15 spike + phases 2-3):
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
// OpenCode companion plugin (no dedicated server per gated agent). The
// gate installs the companion into the OpenCode plugins dir and serves
// verdicts; while no companion-covered shared server is proven, the
// wrap+env fallback below remains the enforcement path.
const COMPANION_FILENAME = "claude-mem-paseo-spawn-filter.js";
const VERDICT_WAIT_MS = 1_500;
const HEARTBEAT_TTL_MS = 45_000;
// Overall bootstrap budget at a gated open: refresh race + heartbeat poll
// must stay well inside the daemon's 30 s waiting-hook budget.
const REFRESH_TIMEOUT_MS = 3_000;
const REFRESH_OVERALL_MS = 4_500;
const REFRESH_FAILED_TTL_MS = 300_000;
const FAIL_OPEN_NOTIFY_WINDOW_MS = 300_000;
const FAIL_OPEN_NOTIFY_MAX_ENTRIES = 200;

const FAIL_OPEN_NOTIFICATION_TEXT: Record<string, { title: string; body: string }> = {
  "launchwrap-unknown": {
    title: "claude-mem gate failed open: launch capability unknown",
    body: "A spawned or background agent opened without the claude-mem gate because its provider's launch-wrap capability is unknown. Its claude-mem traffic may be recorded. Check Paseo/OpenCode plugin logs and versions.",
  },
  "launchwrap-unsupported": {
    title: "claude-mem gate failed open: provider cannot wrap launches",
    body: "A spawned or background agent opened without the claude-mem gate because its provider does not support launchWrap. Its claude-mem traffic may be recorded. Check Paseo/OpenCode plugin logs and versions.",
  },
  "discard-not-listening": {
    title: "claude-mem gate failed open: discard listener unavailable",
    body: "A spawned or background agent opened without the claude-mem gate because the local discard listener is not listening. Its claude-mem traffic may be recorded. Check Paseo/OpenCode plugin logs and versions.",
  },
  "plugin-dir-unavailable": {
    title: "claude-mem gate failed open: plugin wrapper unavailable",
    body: "A spawned or background agent opened without the claude-mem gate because the plugin directory or wrapper.sh was unavailable. Its claude-mem traffic may be recorded. Check Paseo/OpenCode plugin logs and versions.",
  },
  "open-before-error": {
    title: "claude-mem gate failed open: open hook error",
    body: "agent.open.before threw while classifying a Paseo agent, so the open proceeded unchanged (fail-open). Its claude-mem traffic may be recorded. Check Paseo/OpenCode plugin logs and versions.",
  },
  "unknown-classification": {
    title: "claude-mem gate failed open: agent classification unknown",
    body: "An agent open could not be classified (no usable labels, registry entry, or snapshot), so it proceeded unchanged (fail-open). Its claude-mem traffic may be recorded. Check Paseo/OpenCode plugin logs and versions.",
  },
};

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
  sessionId: string | null;
};

function sessionIdFromSnapshot(snapshot: any): string | null {
  return (
    normalizeId(snapshot?.runtimeInfo?.sessionId) ??
    normalizeId(snapshot?.persistence?.sessionId) ??
    normalizeId(snapshot?.persistence?.nativeHandle)
  );
}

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
          sessionId: normalizeId(item?.sessionId),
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
        sessionId: entry.sessionId,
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
      sessionId: previous?.sessionId ?? null,
    });
    return true;
  }

  function mergeSeed(
    items: Array<{
      id: string;
      parentAgentId: string | null;
      background: boolean;
      seenAt: string;
      sessionId?: string | null;
    }>,
  ) {
    let changed = false;
    for (const item of items) {
      if (!item.id) continue;
      const previous = agents.get(item.id);
      if (previous?.source === "event") {
        if (!previous.sessionId && item.sessionId) {
          previous.sessionId = item.sessionId;
          changed = true;
        }
        continue;
      }
      const sessionId = item.sessionId ?? previous?.sessionId ?? null;
      if (
        !previous ||
        previous.parentAgentId !== item.parentAgentId ||
        previous.background !== item.background ||
        previous.sessionId !== sessionId
      ) {
        agents.set(item.id, {
          parentAgentId: item.parentAgentId,
          background: item.background,
          seenAt: item.seenAt,
          source: "seed",
          sessionId,
        });
        changed = true;
      } else {
        previous.source = "seed";
      }
    }
    if (changed) void persist().catch(() => {});
    return changed;
  }

  function setSessionId(id: string, sessionId: string | null): boolean {
    const normalized = normalizeId(sessionId);
    if (!id || !normalized) return false;
    const entry = agents.get(id);
    if (!entry || entry.sessionId === normalized) return false;
    entry.sessionId = normalized;
    void persist().catch(() => {});
    return true;
  }

  function findBySessionId(sessionId: string): RegistryEntry | undefined {
    if (!sessionId) return undefined;
    for (const entry of agents.values()) {
      if (entry.sessionId === sessionId) return entry;
    }
    return undefined;
  }

  function findIdBySessionId(sessionId: string): string | null {
    if (!sessionId) return null;
    for (const [id, entry] of agents.entries()) {
      if (entry.sessionId === sessionId) return id;
    }
    return null;
  }

  function recentUnmappedCount(withinMs = 120_000): number {
    const cutoff = Date.now() - withinMs;
    let count = 0;
    for (const entry of agents.values()) {
      if (!entry.sessionId && Date.parse(entry.seenAt) > cutoff) count += 1;
    }
    return count;
  }

  load();
  return {
    get: (id: string) => agents.get(id),
    recordEvent,
    mergeSeed,
    setSessionId,
    findBySessionId,
    findIdBySessionId,
    recentUnmappedCount,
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

  // --- Notifications (non-blocking, never throw) ---------------------------------
  // Sends through the host's notification surface and logs the outcome. Failure
  // to notify must never affect filtering or an agent open.
  async function sendPaseoNotification(
    notification: { title: string; body: string; key: string },
    meta: Record<string, unknown>,
    legacyFailureLog?: string,
  ): Promise<void> {
    try {
      const notifications = server.notifications;
      if (typeof notifications?.send !== "function") {
        log("notify.failed", {
          ...meta,
          key: notification.key,
          error: "notifications-unavailable",
        });
        return;
      }
      const result = await notifications.send(notification);
      let status: string | null = null;
      let reason: string | null = null;
      let notificationId: string | null = null;
      if (result && typeof result === "object") {
        status = typeof result.status === "string" ? result.status : null;
        if (result.status === "suppressed") reason = result.reason;
        if (result.status === "sent") notificationId = result.notificationId;
      }
      log("notify.result", {
        ...meta,
        key: notification.key,
        status,
        reason,
        notificationId,
      });
    } catch (error) {
      if (legacyFailureLog) log(legacyFailureLog, { error: errorText(error) });
      log("notify.failed", {
        ...meta,
        key: notification.key,
        error: errorText(error),
      });
    }
  }

  const failOpenNotifyAt = new Map<string, number>();

  function notifyFailOpenFailure(reason: string, detail: Record<string, unknown>) {
    try {
      const cwd =
        typeof detail.cwd === "string" && detail.cwd.trim().length > 0
          ? detail.cwd
          : "(unknown)";
      const now = Date.now();
      const rateKey = `${reason}@${cwd}`;
      const last = failOpenNotifyAt.get(rateKey);
      if (last !== undefined && now - last < FAIL_OPEN_NOTIFY_WINDOW_MS) {
        log("failopen.notify_rate_limited", {
          reason,
          cwd,
          retryAfterMs: FAIL_OPEN_NOTIFY_WINDOW_MS - (now - last),
        });
        return;
      }
      for (const [key, at] of failOpenNotifyAt) {
        if (now - at >= FAIL_OPEN_NOTIFY_WINDOW_MS) failOpenNotifyAt.delete(key);
      }
      while (failOpenNotifyAt.size >= FAIL_OPEN_NOTIFY_MAX_ENTRIES) {
        const oldest = failOpenNotifyAt.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        failOpenNotifyAt.delete(oldest);
      }
      failOpenNotifyAt.set(rateKey, now);
      const text = FAIL_OPEN_NOTIFICATION_TEXT[reason] ?? {
        title: `claude-mem gate failed open: ${reason}`,
        body: "A spawned or background agent opened without the claude-mem gate (fail-open). Its claude-mem traffic may be recorded. Check Paseo/OpenCode plugin logs and versions.",
      };
      void sendPaseoNotification(
        {
          title: text.title,
          body: text.body,
          key: `fail-open-${reason}`,
        },
        {
          kind: "fail-open",
          reason,
          cwd,
          agentId: detail.agentId ?? null,
          provider: detail.provider ?? null,
          classification: detail.classification ?? null,
          skipReason: detail.skipReason ?? null,
        },
      );
    } catch (error) {
      log("notify.failed", {
        kind: "fail-open",
        reason,
        error: errorText(error),
      });
    }
  }

  // --- Loopback listener: discard sink + companion verdict/hello routes -------
  // The discard sink serves the wrap+env fallback (non-OpenCode providers and
  // OpenCode before the companion is loaded). The /gate/* routes serve the
  // companion: verdicts keyed by OpenCode session id, and heartbeats that
  // prove which server instances have the companion loaded.
  const discardState = { ready: false, hits: 0, lastError: null as string | null };
  const heartbeats = new Map<
    string,
    {
      serverStartEpochMs: number;
      loadEpochMs: number;
      lastSeenAt: number;
      paseoManaged: boolean;
      discardEnv: boolean;
    }
  >();
  let discardServer: Server | null = null;

  async function handleVerdict(sessionId: string) {
    const deadline = Date.now() + VERDICT_WAIT_MS;
    for (;;) {
      const entry = registry.findBySessionId(sessionId);
      if (entry) {
        const gated = entry.parentAgentId !== null || entry.background;
        log("companion.verdict", { sessionId, gated });
        // agentId is stable across session-id changes (reload after
        // detach): the companion keys buffered suppressed posts by it and
        // flushes them when the verdict flips to not-gated.
        return { gated, known: true, agentId: registry.findIdBySessionId(sessionId) };
      }
      if (registry.recentUnmappedCount() === 0 || Date.now() >= deadline) {
        return { gated: false, known: false };
      }
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
  }

  // Shared secret for /gate/* routes: the companion reads the same token
  // file (plugin data dir, 0600, same user). The discard sink itself stays
  // unauthenticated: wrap-fallback servers post there with no credential
  // path available, and a fake discard post achieves nothing.
  function ensureGateToken(dir: string): string {
    const file = join(dir, "gate-token");
    try {
      const existing = readFileSync(file, "utf8").trim();
      if (/^[A-Za-z0-9_-]{43}$/.test(existing)) {
        try {
          chmodSync(file, 0o600);
        } catch {
          // Best-effort tightening only.
        }
        return existing;
      }
    } catch {
      // Missing/unreadable: (re)generate below.
    }
    const token = randomBytes(32).toString("base64url");
    try {
      mkdirSync(dir, { recursive: true });
      const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(temp, token, { mode: 0o600, flag: "wx" });
      renameSync(temp, file);
    } catch (error) {
      log("gate.token_write_failed", { error: errorText(error) });
    }
    return token;
  }
  const gateToken = ensureGateToken(dataDir);
  const gateTokenBuf = Buffer.from(gateToken);

  async function handleGateRequest(req: any, res: any) {
    try {
      const url = new URL(req.url ?? "/", `http://${DISCARD_HOST}:${DISCARD_PORT}`);
      if (url.pathname.startsWith("/gate/")) {
        const presented = req.headers?.["x-gate-token"];
        const presentedBuf = typeof presented === "string" ? Buffer.from(presented) : null;
        const valid =
          presentedBuf !== null &&
          presentedBuf.length === gateTokenBuf.length &&
          timingSafeEqual(presentedBuf, gateTokenBuf);
        if (!valid) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end("{}");
          return;
        }
      }
      if (url.pathname === "/gate/verdict") {
        const verdict = await handleVerdict(url.searchParams.get("sessionId") ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(verdict));
        return;
      }
      if (url.pathname === "/gate/hello" && req.method === "POST") {
        const chunks: Buffer[] = [];
        let size = 0;
        const helloDeadline = Date.now() + 2_000;
        for await (const chunk of req) {
          if (Date.now() > helloDeadline) throw new Error("hello body timeout");
          size += (chunk as Buffer).length;
          if (size <= 8192) chunks.push(chunk as Buffer);
        }
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
                string,
                unknown
              >;
              const instanceId = normalizeId(body.instanceId);
              const serverStart = body.serverStartEpochMs;
              if (instanceId && typeof serverStart === "number" && Number.isFinite(serverStart)) {
                heartbeats.set(instanceId, {
                  serverStartEpochMs: serverStart,
                  loadEpochMs:
                    typeof body.loadEpochMs === "number" && Number.isFinite(body.loadEpochMs)
                      ? body.loadEpochMs
                      : serverStart,
                  lastSeenAt: Date.now(),
                  paseoManaged: body.paseoManaged === true,
                  discardEnv: body.discardEnv === true,
                });
              }
            } catch {
              // Malformed hello: still answer 200 {}, companion ignores it.
            }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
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
  }

  // Single-shot bind is not enough: a reload race (EADDRINUSE) would
  // silently disable the whole filter for this instance's life. Retry
  // with backoff until disposed; a fresh server object per attempt.
  let discardDisposed = false;
  let discardRetryTimer: NodeJS.Timeout | null = null;
  let discardAttempts = 0;

  function scheduleDiscardRetry() {
    if (discardDisposed) return;
    const wait = Math.min(500 * 2 ** discardAttempts, 5_000);
    discardAttempts += 1;
    discardRetryTimer = setTimeout(startDiscardListener, wait);
    discardRetryTimer.unref?.();
  }

  function startDiscardListener() {
    if (discardDisposed) return;
    discardServer = createServer((req, res) => {
      void handleGateRequest(req, res);
    });
    discardServer.on("error", (error) => {
      discardState.ready = false;
      discardState.lastError = errorText(error);
      log("discard.error", {
        host: DISCARD_HOST,
        port: DISCARD_PORT,
        attempt: discardAttempts,
        error: discardState.lastError,
      });
      // Close the failed server before retrying so a post-listen error
      // cannot leave a competing socket bound to the same port.
      try {
        discardServer?.close(() => {});
      } catch {
        // Already closed.
      }
      scheduleDiscardRetry();
    });
    discardServer.listen(DISCARD_PORT, DISCARD_HOST, () => {
      discardAttempts = 0;
      discardState.ready = true;
      log("discard.listening", { url: `http://${DISCARD_HOST}:${DISCARD_PORT}` });
    });
  }

  try {
    startDiscardListener();
  } catch (error) {
    discardState.lastError = errorText(error);
    log("discard.error", { host: DISCARD_HOST, port: DISCARD_PORT, error: discardState.lastError });
    scheduleDiscardRetry();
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
        void ensureCompanionFile(found).catch(() => {});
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

  // --- Companion installation + coverage -----------------------------------------
  // No manual steps for the user: on load the gate copies the companion into
  // the OpenCode plugins dir (next to claude-mem.js). Tested on Paseo 0.21.3
  // / OpenCode 2.5.1: servers load it at their next prompt (prompt-time hot
  // reload), or through the refresh-assisted bootstrap at a gated open.
  // Upstream does not promise restart-free loading; OpenCode docs note
  // unwatched local dependencies may need a restart. Until coverage is
  // proven, gated OpenCode opens keep the wrap+env fallback.
  function companionDestPath(): string {
    const configDir = process.env.OPENCODE_CONFIG_DIR
      ? process.env.OPENCODE_CONFIG_DIR
      : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
    return join(configDir, "plugins", COMPANION_FILENAME);
  }

  let companionEnsuredForDir: string | null = null;
  const companionEnsureInflight = new Map<string, Promise<void>>();

  async function ensureCompanionFile(dir: string): Promise<void> {
    if (companionEnsuredForDir === dir) return;
    const pending = companionEnsureInflight.get(dir);
    if (pending) return pending;
    const request = (async () => {
      const source = join(dir, "companion", COMPANION_FILENAME);
      let content: string;
      try {
        content = readFileSync(source, "utf8");
      } catch (error) {
        log("companion.source_missing", { source, error: errorText(error) });
        return;
      }
      const dest = companionDestPath();
      try {
        const existing = readFileSync(dest, "utf8");
        if (existing === content) {
          companionEnsuredForDir = dir;
          return;
        }
      } catch {
        // Missing or unreadable: (re)write below.
      }
      await mkdir(dirname(dest), { recursive: true });
      const temp = `${dest}.${process.pid}.tmp`;
      await writeFile(temp, content);
      await rename(temp, dest);
      companionEnsuredForDir = dir;
      log("companion.installed", { path: dest, bytes: content.length });
    })();
    companionEnsureInflight.set(dir, request);
    try {
      await request;
    } finally {
      companionEnsureInflight.delete(dir);
    }
  }

  function companionFileMtime(): number | null {
    try {
      return statSync(companionDestPath()).mtimeMs;
    } catch {
      return null;
    }
  }

  function companionCovered(): boolean {
    const fileMtime = companionFileMtime();
    if (fileMtime === null) return false;
    const now = Date.now();
    for (const [id, beat] of heartbeats) {
      if (now - beat.lastSeenAt > HEARTBEAT_TTL_MS) heartbeats.delete(id);
    }
    // Dedicated fallback instances are excluded: they inherit the discard
    // CLAUDE_MEM_WORKER_URL from the launch env, the shared server never
    // does, so their heartbeats must not fake shared-server coverage.
    // paseoManaged is deliberately NOT required: a discovered external
    // --service server carries no Paseo bridge env, so its (genuinely
    // covering) instances report paseoManaged=false. Any non-discard
    // instance counts, because prompt-time hot reload (verified live) is
    // the actual guarantee: whichever server hosts the session loads the
    // companion at its first prompt, before any capture hook runs.
    const live = [...heartbeats.values()].filter((beat) => !beat.discardEnv);
    if (live.length === 0) return false;
    // At least one live companion instance must have loaded at or after
    // the companion file landed. Load time (not process start): servers
    // hot-reload plugins at prompt time, so an instance loaded after the
    // file landed counts even in a long-running server process. Existence
    // (not all-live) is the right bar: one post-mtime load proves the
    // mechanism works in this server, and every other location loads the
    // companion at its own first prompt before any capture hook runs.
    // A stale instance in an idle location must not block coverage.
    return live.some((beat) => beat.loadEpochMs >= fileMtime);
  }

  // Refresh-assisted bootstrap: with coverage unproven, a gated OpenCode
  // open first triggers providers.refresh for its own cwd. The daemon's
  // refresh path calls plugin.list for that location, which initializes
  // the location's plugin registry (verified live: companion loads with
  // no prompt and no session), so the heartbeat arrives during the open
  // itself and the spawn can go unwrapped with proof in hand. Bounded
  // and deduped per (cwd, file mtime); failure falls through to wrap.
  // Tested on OpenCode 2.5.1: servers also reload plugins at prompt time,
  // so a later prompt can prove coverage; upstream does not promise
  // restart-free loading.
  const refreshInflight = new Map<string, Promise<boolean>>();
  const refreshFailedUntil = new Map<string, number>();
  const refreshNotifiedKeys = new Set<string>();

  async function tryRefreshCover(cwd: string | null, paseo: any): Promise<boolean> {
    const fileMtime = companionFileMtime();
    if (fileMtime === null) return false;
    const key = `${cwd ?? ""}@${fileMtime}`;
    const failedUntil = refreshFailedUntil.get(key);
    if (failedUntil) {
      if (failedUntil > Date.now()) return false;
      refreshFailedUntil.delete(key);
    }
    const pending = refreshInflight.get(key);
    if (pending) return pending;
    const request = (async () => {
      const startedAt = Date.now();
      const fail = () => {
        const now = Date.now();
        for (const [k, until] of refreshFailedUntil) {
          if (until <= now) refreshFailedUntil.delete(k);
        }
        refreshFailedUntil.set(key, now + REFRESH_FAILED_TTL_MS);
        if (!refreshNotifiedKeys.has(key)) {
          refreshNotifiedKeys.add(key);
          void sendPaseoNotification(
            {
              title: "OpenCode companion is not loading",
              body: "claude-mem Paseo spawn filter could not confirm its OpenCode companion loaded. Gated OpenCode agents will use dedicated fallback servers until this is fixed. Check the companion file in the OpenCode plugins directory, the Paseo/OpenCode plugin logs, and your Paseo/OpenCode versions; see plugin logs for details.",
              key: "companion-not-loading",
            },
            { kind: "companion-not-loading", cwd },
            "companion.notify_failed",
          );
        }
        return false;
      };
      try {
        if (typeof paseo?.providers?.refresh !== "function") return fail();
        const result = await withTimeout(
          Promise.resolve().then(() =>
            paseo.providers.refresh({ cwd: cwd ?? undefined, providers: ["opencode"] }),
          ),
          REFRESH_TIMEOUT_MS,
        );
        if (result.kind !== "value") {
          log("companion.refresh_failed", { cwd, kind: result.kind });
          return fail();
        }
        const deadline = startedAt + REFRESH_OVERALL_MS;
        while (Date.now() < deadline) {
          if (companionCovered()) return true;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return companionCovered() || fail();
      } catch (error) {
        log("companion.refresh_failed", { cwd, error: errorText(error) });
        return fail();
      } finally {
        refreshInflight.delete(key);
      }
    })();
    refreshInflight.set(key, request);
    return request;
  }

  // Provider launchWrap capability (docs: a wrap for a provider without it
  // fails the open). Feature-detected and cached; unknown means keep the
  // current wrap behaviour for built-in providers.
  let launchWrapByProvider: Map<string, boolean> | null = null;
  let providerCapsInFlight: Promise<void> | null = null;

  function ensureProviderCaps(paseo: any): Promise<void> {
    if (launchWrapByProvider || providerCapsInFlight) return providerCapsInFlight ?? Promise.resolve();
    if (typeof paseo?.providers?.snapshot !== "function") return Promise.resolve();
    providerCapsInFlight = (async () => {
      try {
        const result = await withTimeout(
          Promise.resolve().then(() => paseo.providers.snapshot()),
          1_000,
        );
        if (result.kind !== "value") return;
        const entries: any[] = Array.isArray(result.value)
          ? result.value
          : Array.isArray((result.value as any)?.entries)
            ? (result.value as any).entries
            : Array.isArray((result.value as any)?.providers)
              ? (result.value as any).providers
              : [];
        const caps = new Map<string, boolean>();
        for (const entry of entries) {
          const provider = normalizeId(entry?.provider ?? entry?.id);
          if (provider && typeof entry?.launchWrap === "boolean") {
            caps.set(provider, entry.launchWrap);
          }
        }
        if (caps.size > 0) {
          launchWrapByProvider = caps;
          log("provider.caps", { launchWrap: Object.fromEntries(caps) });
        }
      } catch {
        // Capability check is best-effort; default to current behaviour.
      } finally {
        providerCapsInFlight = null;
      }
    })();
    return providerCapsInFlight;
  }

  // --- Registry seeding at first hook --------------------------------------------
  let seedPromise: Promise<void> | null = null;
  let seedRetryAfter = 0;

  function ensureSeeded(): Promise<void> {
    if (seedPromise) return seedPromise;
    if (Date.now() < seedRetryAfter) return Promise.resolve();
    let seedSucceeded = false;
    seedPromise = (async () => {
      const daemon = await connectHostDaemon();
      if (!daemon) {
        log("seed.unavailable", { reason: "host daemon client unavailable", mode: "events-only" });
        return;
      }
      try {
        const rows: Array<{
          id: string;
          parentAgentId: string | null;
          background: boolean;
          seenAt: string;
          sessionId: string | null;
        }> = [];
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
              sessionId: sessionIdFromSnapshot(agent),
            });
          }
          const next =
            result?.pageInfo?.hasMore === false ? null : normalizeId(result?.pageInfo?.nextCursor);
          if (!next) break;
          cursor = next;
        }
        const changed = registry.mergeSeed(rows);
        seedSucceeded = true;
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
    // Failure must not poison future hooks forever: allow a retry on the
    // next hook when this attempt did not complete a seed.
    void seedPromise.then(() => {
      if (!seedSucceeded) {
        seedPromise = null;
        seedRetryAfter = Date.now() + 30_000;
      }
    });
    return seedPromise;
  }

  // --- Snapshot fallback (bounded + cached) --------------------------------------
  type SnapshotInfo = {
    parentAgentId: string | null;
    background: boolean;
    sessionId: string | null;
  };
  type SnapshotState = "hit" | "miss" | "timeout" | "error" | "cached" | "unavailable";
  const snapshotCache = new Map<string, { info: SnapshotInfo | null; expiresAt: number }>();

  function pruneSnapshotCache() {
    while (snapshotCache.size > SNAPSHOT_CACHE_LIMIT) {
      const oldest = snapshotCache.keys().next().value as string | undefined;
      if (!oldest) break;
      snapshotCache.delete(oldest);
    }
  }

  async function lookupSnapshot(
    paseo: any,
    agentId: string,
    options?: { bypassCache?: boolean },
  ): Promise<{ info: SnapshotInfo | null; state: SnapshotState; error?: string }> {
    const now = Date.now();
    const cached = snapshotCache.get(agentId);
    if (!options?.bypassCache && cached && cached.expiresAt > now) {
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
        snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS }); pruneSnapshotCache();
        return { info: null, state: "timeout" };
      }
      if (result.kind === "error") {
        snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS }); pruneSnapshotCache();
        return { info: null, state: "error", error: result.error };
      }
      const snapshot = (result.value as any)?.agent ?? null;
      if (!snapshot || typeof snapshot !== "object") {
        snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS }); pruneSnapshotCache();
        return { info: null, state: "miss" };
      }
      logSnapshotShape("refresh", snapshot as Record<string, unknown>, agentId);
      const info: SnapshotInfo = {
        parentAgentId:
          normalizeId((snapshot as any).parentAgentId) ?? parentFromLabels((snapshot as any).labels),
        background: (snapshot as any).background === true,
        sessionId: sessionIdFromSnapshot(snapshot),
      };
      snapshotCache.set(agentId, { info, expiresAt: now + SNAPSHOT_HIT_TTL_MS });
      pruneSnapshotCache();
      return { info, state: "hit" };
    } catch (error) {
      snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS }); pruneSnapshotCache();
      return { info: null, state: "error", error: errorText(error) };
    }
  }

  // --- Session-id mapping learner (agentId -> OpenCode session id)--------------
  // The companion verdict endpoint answers by OpenCode session id, so the
  // gate must learn which session belongs to which Paseo agent. By the time
  // create.after fires, the provider has created and persisted its session,
  // so a snapshot refresh should already carry runtimeInfo.sessionId; retry
  // briefly in case it lands a moment later. Detached and bounded: verdict
  // queries additionally wait for pending mappings (see the listener).
  const learning = new Set<string>();

  function learnSessionId(agentId: string, paseo: any) {
    if (!agentId || learning.has(agentId)) return;
    if (registry.get(agentId)?.sessionId) return;
    learning.add(agentId);
    void (async () => {
      try {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          if (registry.get(agentId)?.sessionId) return;
          const snap = await lookupSnapshot(paseo, agentId, { bypassCache: true });
          if (snap.info?.sessionId && registry.setSessionId(agentId, snap.info.sessionId)) {
            const entry = registry.get(agentId);
            log("session.mapped", {
              agentId,
              sessionId: snap.info.sessionId,
              gated: (entry?.parentAgentId ?? null) !== null || entry?.background === true,
              attempts: attempt + 1,
            });
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      } catch {
        // Mapping is best-effort; verdicts fail open to not-gated.
      } finally {
        learning.delete(agentId);
      }
    })();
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

  let updatesRetryAfter = 0;

  function ensureAgentUpdates(paseo: any) {
    if (updatesStarted || typeof paseo?.agents?.list !== "function") return;
    if (Date.now() < updatesRetryAfter) return;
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
          updatesStarted = false;
          updatesRetryAfter = Date.now() + 30_000;
          return;
        }
        subscription.subscribe({
          snapshot: () => {},
          update: (message: any) => applyAgentUpdate(message),
          error: (error: any) => {
            log("updates.error", { error: errorText(error) });
            updatesStarted = false;
            updatesRetryAfter = Date.now() + 30_000;
          },
        });
      })
      .catch((error: any) => {
        log("updates.failed", { error: errorText(error) });
        updatesStarted = false;
        updatesRetryAfter = Date.now() + 30_000;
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
          if (snap.info.sessionId) registry.setSessionId(agentId, snap.info.sessionId);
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
      if (classification === "unknown" && GATE_MODE === "enabled") {
        notifyFailOpenFailure("unknown-classification", base);
      }
      return request;
    }

    if (GATE_MODE !== "enabled") {
      log("open.classify", { ...base, action: "log-only" });
      return request;
    }

    // A wrap on a provider without launchWrap support fails the open, so
    // for non-OpenCode providers await the (1 s bounded) capability fetch
    // before deciding; OpenCode is verified capable and never waits here.
    if (request?.provider && request.provider !== "opencode") {
      await ensureProviderCaps(paseo);
    } else {
      void ensureProviderCaps(paseo);
    }
    if (pluginDir && companionEnsuredForDir !== pluginDir) {
      void ensureCompanionFile(pluginDir).catch(() => {});
    }

    // OpenCode sessions on a companion-covered shared server need no wrap
    // (the companion suppresses capture in-process). With coverage
    // unproven, trigger a provider refresh for this spawn's cwd first:
    // it initializes that location's plugins (companion included) and
    // the resulting heartbeat proves coverage before the decision. Only
    // if that fails does the wrap+env fallback below apply. Tested on
    // OpenCode 2.5.1: servers also reload plugins at prompt time; upstream
    // does not promise restart-free loading.
    if (request?.provider === "opencode" && companionCovered()) {
      log("open.classify", { ...base, action: "companion-covered" });
      return request;
    }
    if (
      request?.provider === "opencode" &&
      companionFileMtime() !== null &&
      (await tryRefreshCover(request?.cwd ?? null, paseo))
    ) {
      log("open.classify", { ...base, action: "companion-covered", viaRefresh: true });
      return request;
    }

    // Unknown capability (fetch failed/pending/entry missing) must not
    // wrap a non-OpenCode provider: a wrap there would fail the open.
    // Fail open to counted instead. OpenCode is verified launchWrap-capable,
    // so its existing false check below still applies it normally.
    if (
      request?.provider &&
      request.provider !== "opencode" &&
      launchWrapByProvider?.get(request.provider) !== true
    ) {
      log("open.classify", {
        ...base,
        action: "unchanged",
        skipReason: "launchwrap-unknown",
      });
      notifyFailOpenFailure("launchwrap-unknown", {
        ...base,
        skipReason: "launchwrap-unknown",
      });
      return request;
    }

    if (
      request?.provider &&
      launchWrapByProvider?.get(request.provider) === false
    ) {
      log("open.classify", {
        ...base,
        action: "unchanged",
        skipReason: "launchwrap-unsupported",
      });
      notifyFailOpenFailure("launchwrap-unsupported", {
        ...base,
        skipReason: "launchwrap-unsupported",
      });
      return request;
    }

    if (!discardState.ready || !discardServer) {
      log("open.classify", {
        ...base,
        action: "unchanged",
        skipReason: "discard-not-listening",
        discardError: discardState.lastError,
      });
      notifyFailOpenFailure("discard-not-listening", {
        ...base,
        skipReason: "discard-not-listening",
      });
      return request;
    }

    let dir = pluginDir;
    if (dir && !existsSync(join(dir, "wrapper.sh"))) {
      pluginDir = null;
      dir = null;
    }
    if (!dir) {
      const resolved = await withTimeout(resolvePluginDir(), PLUGIN_DIR_WAIT_MS);
      if (resolved.kind === "value") dir = resolved.value;
    }
    if (!dir) {
      log("open.classify", { ...base, action: "unchanged", skipReason: "plugin-dir-unavailable" });
      notifyFailOpenFailure("plugin-dir-unavailable", {
        ...base,
        skipReason: "plugin-dir-unavailable",
      });
      return request;
    }

    if (!existsSync(join(dir, "wrapper.sh"))) {
      log("open.classify", { ...base, action: "unchanged", skipReason: "plugin-dir-unavailable" });
      notifyFailOpenFailure("plugin-dir-unavailable", {
        ...base,
        skipReason: "plugin-dir-unavailable",
      });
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
      if (agent.provider === "opencode") learnSessionId(agent.id, paseo);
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
        labelKeys: Object.keys(request.labels ?? {}),
        capabilities: request.capabilities,
        envKeys: Object.keys(request.env ?? {}),
      });
      return await classifyOpen(request, paseo);
    } catch (error) {
      log("open.before.error", { agentId: request?.agentId ?? null, error: errorText(error) });
      notifyFailOpenFailure("open-before-error", {
        agentId: request?.agentId ?? null,
        cwd: request?.cwd ?? null,
        provider: request?.provider ?? null,
        classification: "unknown",
        skipReason: "open-before-error",
        error: errorText(error),
      });
      return request;
    }
  });

  server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    try {
      log("turn.before", { id: agent.id, parentAgentId: agent.parentAgentId, turnId });
      recordAgent(agent);
      if (agent.provider === "opencode") learnSessionId(agent.id, paseo);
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

  return async () => {
    discardDisposed = true;
    if (discardRetryTimer) clearTimeout(discardRetryTimer);
    try {
      (discardServer as any)?.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        if (!discardServer) return resolve();
        const timer = setTimeout(resolve, 2_000);
        try {
          discardServer.close(() => {
            clearTimeout(timer);
            resolve();
          });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    } catch (error) {
      log("discard.close_failed", { error: errorText(error) });
    }
    // Remove the auto-installed companion so disable/remove leaves no
    // residue. Cleanup also runs on reload, where the next load re-drops
    // the file (ensureCompanionFile) and the wrap fallback covers the
    // brief window. Only delete when the file is still exactly ours.
    try {
      if (!pluginDir) {
        const resolved = await withTimeout(resolvePluginDir(), 2_000);
        if (resolved.kind === "value" && resolved.value) pluginDir = resolved.value;
      }
      const dest = companionDestPath();
      let existing: string | null = null;
      try {
        existing = readFileSync(dest, "utf8");
      } catch {
        existing = null;
      }
      if (existing !== null) {
        // Prefer byte-identity with the shipped source; when the plugin
        // dir never resolved, fall back to the companion's own id marker
        // so cleanup still leaves no residue in the common case.
        let ours = existing.includes('id: "claude-mem-paseo-spawn-filter"');
        if (pluginDir) {
          try {
            ours = existing === readFileSync(join(pluginDir, "companion", COMPANION_FILENAME), "utf8");
          } catch {
            // Keep the marker-based verdict.
          }
        }
        if (ours) {
          await unlink(dest);
          log("companion.removed", { path: dest });
        }
      }
    } catch (error) {
      log("companion.remove_failed", { error: errorText(error) });
    }
  };
}
