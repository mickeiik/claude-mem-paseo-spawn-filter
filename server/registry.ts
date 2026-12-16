import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { errorText, log, normalizeId } from "./shared";

const REGISTRY_LIMIT = 2000;

export type RegistryEntry = {
  parentAgentId: string | null;
  background: boolean;
  seenAt: string;
  source: "event" | "persisted" | "seed";
  sessionId: string | null;
};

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

export type Registry = ReturnType<typeof createRegistry>;
