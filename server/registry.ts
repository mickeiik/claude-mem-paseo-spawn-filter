import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { errorText, log, normalizeId } from "./shared";

const REGISTRY_LIMIT = 2000;
const SESSION_ALIAS_LIMIT = 8;

export type RegistryEntry = {
  parentAgentId: string | null;
  rawBackground: boolean;
  background: boolean;
  workspaceBackground: boolean;
  internal: boolean;
  mappingPending: boolean;
  seenAt: string;
  source: "event" | "persisted" | "seed";
  sessionId: string | null;
  previousSessionIds: string[];
};

function normalizeAliases(value: unknown, current: string | null): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const normalized = normalizeId(item);
    if (!normalized || normalized === current || out.includes(normalized)) continue;
    out.push(normalized);
    if (out.length >= SESSION_ALIAS_LIMIT) break;
  }
  return out;
}

export function createRegistry(dataDir: string) {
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
        const workspaceBackground = item?.workspaceBackground === true;
        const internal = item?.internal === true;
        // Older entries only stored the effective background flag.
        const rawBackground = item?.rawBackground === true || item?.background === true;
        const sessionId = normalizeId(item?.sessionId);
        agents.set(id, {
          parentAgentId: normalizeId(item?.parentAgentId),
          rawBackground,
          background: rawBackground || workspaceBackground || internal,
          workspaceBackground,
          internal,
          mappingPending: item?.mappingPending === true,
          seenAt: typeof item?.seenAt === "string" ? item.seenAt : new Date(0).toISOString(),
          source: "persisted",
          sessionId,
          previousSessionIds: normalizeAliases(item?.previousSessionIds, sessionId),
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
        rawBackground: entry.rawBackground,
        background: entry.background,
        workspaceBackground: entry.workspaceBackground,
        internal: entry.internal,
        mappingPending: entry.mappingPending,
        seenAt: entry.seenAt,
        sessionId: entry.sessionId,
        previousSessionIds: entry.previousSessionIds,
      }));
    const run = writeChain.then(async () => {
      await mkdir(dirname(filePath), { recursive: true });
      const temp = `${filePath}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify({ version: 2, agents: snapshot }));
      await rename(temp, filePath);
    });
    writeChain = run.catch((error) => {
      log("registry.write_failed", { path: filePath, error: errorText(error) });
    });
    return run;
  }

  function ensureEntry(id: string): RegistryEntry {
    let entry = agents.get(id);
    if (!entry) {
      entry = {
        parentAgentId: null,
        rawBackground: false,
        background: false,
        workspaceBackground: false,
        internal: false,
        mappingPending: false,
        seenAt: new Date().toISOString(),
        source: "event",
        sessionId: null,
        previousSessionIds: [],
      };
      agents.set(id, entry);
    }
    return entry;
  }

  function recordEvent(id: string, parentAgentId: string | null, background: boolean): boolean {
    if (!id) return false;
    const previous = agents.get(id);
    const rawBackground = background === true;
    const effectiveBackground =
      rawBackground || previous?.workspaceBackground === true || previous?.internal === true;
    if (
      previous &&
      previous.parentAgentId === parentAgentId &&
      previous.rawBackground === rawBackground &&
      previous.background === effectiveBackground
    ) {
      // Keep event knowledge authoritative over a later seed.
      previous.source = "event";
      return false;
    }
    agents.set(id, {
      parentAgentId,
      rawBackground,
      background: effectiveBackground,
      workspaceBackground: previous?.workspaceBackground === true,
      internal: previous?.internal === true,
      mappingPending: previous?.mappingPending === true,
      seenAt: new Date().toISOString(),
      source: "event",
      sessionId: previous?.sessionId ?? null,
      previousSessionIds: previous?.previousSessionIds ?? [],
    });
    return true;
  }

  function markWorkspaceBackground(id: string): boolean {
    if (!id) return false;
    const entry = ensureEntry(id);
    if (entry.workspaceBackground && entry.background) return false;
    entry.workspaceBackground = true;
    entry.background = true;
    entry.seenAt = new Date().toISOString();
    void persist().catch(() => {});
    return true;
  }

  function markInternal(id: string): boolean {
    if (!id) return false;
    const entry = ensureEntry(id);
    if (entry.internal && entry.background) return false;
    entry.internal = true;
    entry.background = true;
    entry.seenAt = new Date().toISOString();
    void persist().catch(() => {});
    return true;
  }

  function markMappingPending(id: string, pending: boolean): boolean {
    if (!id) return false;
    const entry = ensureEntry(id);
    if (entry.mappingPending === pending) return false;
    entry.mappingPending = pending;
    if (pending) entry.seenAt = new Date().toISOString();
    void persist().catch(() => {});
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
        const seedSessionId = normalizeId(item.sessionId);
        if (seedSessionId && previous.sessionId !== seedSessionId) {
          if (previous.sessionId) {
            previous.previousSessionIds = [
              previous.sessionId,
              ...previous.previousSessionIds.filter(
                (value) => value !== previous.sessionId && value !== seedSessionId,
              ),
            ].slice(0, SESSION_ALIAS_LIMIT);
          }
          previous.sessionId = seedSessionId;
          previous.mappingPending = false;
          changed = true;
        }
        continue;
      }
      const seedSessionId = normalizeId(item.sessionId);
      const sessionId = seedSessionId ?? previous?.sessionId ?? null;
      const previousSessionIds =
        seedSessionId && previous?.sessionId && previous.sessionId !== seedSessionId
          ? [
              previous.sessionId,
              ...(previous.previousSessionIds ?? []).filter(
                (value) => value !== previous.sessionId && value !== seedSessionId,
              ),
            ].slice(0, SESSION_ALIAS_LIMIT)
          : previous?.previousSessionIds ?? [];
      const rawBackground = item.background === true;
      const effectiveBackground =
        rawBackground || previous?.workspaceBackground === true || previous?.internal === true;
      if (
        !previous ||
        previous.parentAgentId !== item.parentAgentId ||
        previous.background !== effectiveBackground ||
        previous.sessionId !== sessionId
      ) {
        agents.set(item.id, {
          parentAgentId: item.parentAgentId,
          rawBackground,
          background: effectiveBackground,
          workspaceBackground: previous?.workspaceBackground === true,
          internal: previous?.internal === true,
          mappingPending: previous?.mappingPending === true,
          seenAt: item.seenAt,
          source: "seed",
          sessionId,
          previousSessionIds,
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
    if (!entry) return false;
    const sessionChanged = entry.sessionId !== normalized;
    const pendingChanged = entry.mappingPending === true;
    if (!sessionChanged && !pendingChanged) return false;
    if (sessionChanged) {
      if (entry.sessionId) {
        entry.previousSessionIds = [
          entry.sessionId,
          ...entry.previousSessionIds.filter(
            (value) => value !== entry.sessionId && value !== normalized,
          ),
        ].slice(0, SESSION_ALIAS_LIMIT);
      }
      entry.sessionId = normalized;
      entry.seenAt = new Date().toISOString();
    }
    entry.mappingPending = false;
    void persist().catch(() => {});
    return sessionChanged;
  }

  function matchesSession(entry: RegistryEntry, sessionId: string): boolean {
    return entry.sessionId === sessionId || entry.previousSessionIds.includes(sessionId);
  }

  function findBySessionId(sessionId: string): RegistryEntry | undefined {
    if (!sessionId) return undefined;
    for (const entry of agents.values()) {
      if (matchesSession(entry, sessionId)) return entry;
    }
    return undefined;
  }

  function findIdBySessionId(sessionId: string): string | null {
    if (!sessionId) return null;
    for (const [id, entry] of agents.entries()) {
      if (matchesSession(entry, sessionId)) return id;
    }
    return null;
  }

  function recentPendingMappingCount(withinMs = 120_000): number {
    const cutoff = Date.now() - withinMs;
    let count = 0;
    for (const entry of agents.values()) {
      if (
        (!entry.sessionId || entry.mappingPending) &&
        Date.parse(entry.seenAt) > cutoff
      ) {
        count += 1;
      }
    }
    return count;
  }

  load();
  return {
    get: (id: string) => agents.get(id),
    recordEvent,
    markWorkspaceBackground,
    markInternal,
    markMappingPending,
    mergeSeed,
    setSessionId,
    findBySessionId,
    findIdBySessionId,
    recentPendingMappingCount,
    persist: () => void persist().catch(() => {}),
    size: () => agents.size,
  };
}

export type Registry = ReturnType<typeof createRegistry>;
