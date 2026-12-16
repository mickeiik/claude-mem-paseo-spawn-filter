import { connectHostDaemon } from "./host-daemon";
import type { ClaudeMemSubagentSettings } from "./claude-mem-settings";
import type { Notifier } from "./notifications";
import type { ProviderRegistry } from "./providers/types";
import type { Registry } from "./registry";
import {
  GATE_MODE,
  PARENT_LABEL,
  errorText,
  log,
  normalizeId,
  parentFromLabels,
  short,
  usableLabels,
  withTimeout,
} from "./shared";

const SNAPSHOT_TIMEOUT_MS = 500;
const SNAPSHOT_HIT_TTL_MS = 60_000;
const SNAPSHOT_MISS_TTL_MS = 5_000;
const SNAPSHOT_CACHE_LIMIT = 500;
const SEED_PAGE_LIMIT = 200;
const SEED_MAX_PAGES = 100;

function sessionIdFromSnapshot(snapshot: any): string | null {
  return (
    normalizeId(snapshot?.runtimeInfo?.sessionId) ??
    normalizeId(snapshot?.persistence?.sessionId) ??
    normalizeId(snapshot?.persistence?.nativeHandle)
  );
}

let snapshotShapeLogged = false;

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

export function createAgentController(options: {
  registry: Registry;
  notifier: Notifier;
  readSettings: () => ClaudeMemSubagentSettings;
  providers: ProviderRegistry;
}) {
  const { registry, notifier, readSettings, providers } = options;
  const { notifyFailOpenFailure } = notifier;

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
        snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS });
        pruneSnapshotCache();
        return { info: null, state: "timeout" };
      }
      if (result.kind === "error") {
        snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS });
        pruneSnapshotCache();
        return { info: null, state: "error", error: result.error };
      }
      const snapshot = (result.value as any)?.agent ?? null;
      if (!snapshot || typeof snapshot !== "object") {
        snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS });
        pruneSnapshotCache();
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
      snapshotCache.set(agentId, { info: null, expiresAt: now + SNAPSHOT_MISS_TTL_MS });
      pruneSnapshotCache();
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

  function observeAgent(agent: any, paseo: any) {
    providers.observeAgent(agent, paseo, { registry, lookupSnapshot });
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
        // Only notify when the gate would actually act: with both skip flags
        // off, or for an unsupported provider, this plugin is a no-op.
        const claudeMemSettings = readSettings();
        const skipEnabled =
          claudeMemSettings?.skipObservations === true ||
          claudeMemSettings?.skipContext === true;
        if (skipEnabled && providers.get(request?.provider)) {
          notifyFailOpenFailure("unknown-classification", base);
        }
      }
      return request;
    }

    if (GATE_MODE !== "enabled") {
      log("open.classify", { ...base, action: "log-only" });
      return request;
    }

    // The Paseo plugin has no settings of its own: it follows claude-mem's
    // OpenCode plugin subagent flags. When both are off, this open behaves
    // normally (no companion filtering is requested for the session).
    const claudeMemSettings = readSettings();
    const claudeMem = {
      skipObservations: claudeMemSettings?.skipObservations === true,
      skipContext: claudeMemSettings?.skipContext === true,
    };
    if (!claudeMem.skipObservations && !claudeMem.skipContext) {
      log("open.classify", {
        ...base,
        action: "unchanged",
        skipReason: "claude-mem-skip-flags-disabled",
        claudeMem,
      });
      return request;
    }

    const providerAdapter = providers.get(request?.provider);
    if (!providerAdapter) {
      // Only OpenCode + the claude-mem OpenCode plugin is supported. Other
      // Paseo providers are intentionally untouched (normal behavior).
      log("open.classify", {
        ...base,
        action: "unchanged",
        skipReason: "unsupported-provider",
        claudeMem,
      });
      return request;
    }

    providers.syncForPluginDir();

    // The OpenCode companion is the only enforcement path: it reads the
    // per-session verdict (classification + claude-mem skip flags) and applies
    // capture/context suppression in-process. If coverage is not yet proven,
    // trigger the refresh-assisted bootstrap for this cwd to initialize the
    // location's plugins and prove coverage; the open itself always proceeds
    // unchanged (fail-open) and the companion still enforces if it loads.
    if (providerAdapter.companionCovered?.(request?.cwd ?? null)) {
      log("open.classify", { ...base, action: "companion-covered", claudeMem });
      return request;
    }
    if (await providerAdapter.tryRefreshCover?.(request?.cwd ?? null, paseo)) {
      log("open.classify", {
        ...base,
        action: "companion-covered",
        viaRefresh: true,
        claudeMem,
      });
      return request;
    }
    log("open.classify", {
      ...base,
      action: "unchanged",
      skipReason: "companion-not-covered",
      claudeMem,
    });
    return request;
  }

  return { ensureSeeded, ensureAgentUpdates, recordAgent, observeAgent, classifyOpen };
}

export type AgentController = ReturnType<typeof createAgentController>;
