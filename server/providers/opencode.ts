import { readFileSync, statSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { HEARTBEAT_TTL_MS, errorText, log, withTimeout } from "../shared";
import type { ProviderAdapter, ProviderAgentContext, ProviderDependencies } from "./types";

// OpenCode companion plugin (the only enforcement path). The gate installs
// the companion into the OpenCode plugins dir and serves verdicts; gated opens
// always proceed unchanged and rely on the companion loading.
const COMPANION_FILENAME = "claude-mem-paseo-spawn-filter.js";
// Overall bootstrap budget at an open: refresh race + heartbeat poll
// must stay well inside the daemon's 30 s waiting-hook budget.
const REFRESH_TIMEOUT_MS = 3_000;
const REFRESH_OVERALL_MS = 4_500;
const REFRESH_FAILED_TTL_MS = 300_000;

export function createOpenCodeProvider(deps: ProviderDependencies): ProviderAdapter {
  const { pluginDir, heartbeats, sendPaseoNotification } = deps;

  // --- Companion installation + coverage -----------------------------------------
  // No manual steps for the user: on load the gate copies the companion into
  // the OpenCode plugins dir (next to claude-mem.js). Tested on Paseo 0.21.3
  // / OpenCode 2.5.1: servers load it at their next prompt (prompt-time hot
  // reload), or through the refresh-assisted bootstrap at an open. Upstream
  // does not promise restart-free loading; OpenCode docs note unwatched local
  // dependencies may need a restart. If the companion does not load, opens
  // fail open unchanged and the user is notified.
  function companionDestPath(): string {
    const configDir = process.env.OPENCODE_CONFIG_DIR
      ? process.env.OPENCODE_CONFIG_DIR
      : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
    return join(configDir, "plugins", COMPANION_FILENAME);
  }

  let companionEnsuredForDir: string | null = null;
  const companionEnsureInflight = new Map<string, Promise<void>>();

  async function ensureCompanionFile(dir: string): Promise<void> {
    if (companionEnsuredForDir === dir) {
      if (companionFileMtime() !== null) return;
      companionEnsuredForDir = null;
    }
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

  function syncCompanionForPluginDir() {
    const dir = pluginDir.getPluginDir();
    if (dir && (companionEnsuredForDir !== dir || companionFileMtime() === null)) {
      void ensureCompanionFile(dir).catch(() => {});
    }
  }

  function companionFileMtime(): number | null {
    try {
      return statSync(companionDestPath()).mtimeMs;
    } catch {
      return null;
    }
  }

  function normalizeDirectory(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim().replace(/\/+$/, "");
    return trimmed.length > 0 ? trimmed : null;
  }

  function companionCovered(cwd: string | null = null): boolean {
    const fileMtime = companionFileMtime();
    if (fileMtime === null) return false;
    const now = Date.now();
    for (const [id, beat] of heartbeats) {
      if (now - beat.lastSeenAt > HEARTBEAT_TTL_MS) heartbeats.delete(id);
    }
    const target = normalizeDirectory(cwd);
    // Coverage must be proven for the target location: a companion-loaded
    // location elsewhere in the same process/host does not prove this
    // workspace's server loaded it. When no target cwd is known coverage is
    // treated as unproven (fail-open).
    if (!target) return false;
    // paseoManaged is deliberately NOT required: a discovered external
    // --service server carries no Paseo bridge env, so its (genuinely
    // covering) instances report paseoManaged=false.
    const live = [...heartbeats.values()].filter((beat) =>
      beat.directories.some((directory) => normalizeDirectory(directory) === target),
    );
    if (live.length === 0) return false;
    // At least one live companion instance for this location must have loaded
    // at or after the companion file landed. Load time (not process start):
    // servers hot-reload plugins at prompt time, so an instance loaded after
    // the file landed counts even in a long-running server process. Prefer the
    // per-directory load epoch so a reload in one directory does not mask a
    // stale load in another; older heartbeats fall back to loadEpochMs.
    // Existence (not all-live) is the right bar: one post-mtime load proves
    // the mechanism works for this location; a stale instance in an idle
    // location must not block coverage.
    return live.some(
      (beat) => (beat.directoryLoadEpochs?.[target] ?? beat.loadEpochMs) >= fileMtime,
    );
  }

  // Refresh-assisted bootstrap: with coverage unproven, a gated OpenCode
  // open first triggers providers.refresh for its own cwd. The daemon's
  // refresh path calls plugin.list for that location, which initializes
  // the location's plugin registry (verified live: companion loads with
  // no prompt and no session), so the heartbeat arrives during the open
  // itself. Bounded and deduped per (cwd, file mtime). If coverage cannot
  // be proven, the open still proceeds unchanged (fail-open) and the user is
  // notified once per cwd+mtime. Tested on OpenCode 2.5.1: servers also
  // reload plugins at prompt time, so a later prompt can prove coverage;
  // upstream does not promise restart-free loading.
  const refreshInflight = new Map<string, Promise<boolean>>();
  const refreshFailedUntil = new Map<string, number>();
  const refreshNotifiedKeys = new Set<string>();

  async function tryRefreshCover(cwd: string | null, paseo: any): Promise<boolean> {
    let fileMtime = companionFileMtime();
    if (fileMtime === null) {
      const resolved = await withTimeout(pluginDir.resolvePluginDir(), 1_000);
      if (resolved.kind === "value" && resolved.value) {
        await ensureCompanionFile(resolved.value).catch(() => {});
        fileMtime = companionFileMtime();
      }
    }
    const key = `${cwd ?? ""}@${fileMtime ?? "missing"}`;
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
              body: "claude-mem Paseo spawn filter could not confirm its OpenCode companion loaded. Spawned/background OpenCode agents will not be filtered until this is fixed. Check the companion file in the OpenCode plugins directory, the Paseo/OpenCode plugin logs, and your Paseo/OpenCode versions; see plugin logs for details.",
              key: "companion-not-loading",
            },
            { kind: "companion-not-loading", cwd },
            "companion.notify_failed",
          );
        }
        return false;
      };
      try {
        if (fileMtime === null) return fail();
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
          if (companionCovered(cwd)) return true;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return companionCovered(cwd) || fail();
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

  // --- Session-id mapping learner (agentId -> OpenCode session id)--------------
  // The companion verdict endpoint answers by OpenCode session id, so the
  // gate must learn which session belongs to which Paseo agent. By the time
  // create.after fires, the provider has created and persisted its session,
  // so a snapshot refresh should already carry runtimeInfo.sessionId; retry
  // briefly in case it lands a moment later. Detached and bounded: verdict
  // queries additionally wait for pending mappings (see the listener).
  const learning = new Set<string>();

  function learnSessionId(agentId: string, paseo: any, context: ProviderAgentContext) {
    const { registry, lookupSnapshot } = context;
    if (!agentId || learning.has(agentId)) return;
    learning.add(agentId);
    void (async () => {
      try {
        for (let attempt = 0; attempt < 24; attempt += 1) {
          const snap = await lookupSnapshot(paseo, agentId, { bypassCache: true });
          if (snap.info?.sessionId) {
            const previousSessionId = registry.get(agentId)?.sessionId ?? null;
            const changed = registry.setSessionId(agentId, snap.info.sessionId);
            if (changed) {
              const entry = registry.get(agentId);
              log("session.mapped", {
                agentId,
                sessionId: snap.info.sessionId,
                previousSessionId,
                gated: (entry?.parentAgentId ?? null) !== null || entry?.background === true,
                attempts: attempt + 1,
              });
            }
            // A snapshot session id is definitive for this point in time,
            // including when it matches the existing mapping.
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } catch {
        // Mapping is best-effort; verdicts fail open to not-gated.
      } finally {
        learning.delete(agentId);
      }
    })();
  }

  async function removeCompanion() {
    // Remove the auto-installed companion so disable/remove leaves no
    // residue. Cleanup also runs on reload, where the next load re-drops
    // the file (ensureCompanionFile), so briefly there is no enforcement.
    // Only delete when the file is still exactly ours.
    try {
      if (!pluginDir.getPluginDir()) {
        const resolved = await withTimeout(pluginDir.resolvePluginDir(), 2_000);
        if (resolved.kind === "value" && resolved.value) pluginDir.setPluginDir(resolved.value);
      }
      const dir = pluginDir.getPluginDir();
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
        if (dir) {
          try {
            ours = existing === readFileSync(join(dir, "companion", COMPANION_FILENAME), "utf8");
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
  }

  return {
    id: "opencode",
    onPluginDirResolved(dir: string) {
      void ensureCompanionFile(dir).catch(() => {});
    },
    syncForPluginDir: syncCompanionForPluginDir,
    companionCovered,
    tryRefreshCover,
    observeAgent(agent: any, paseo: any, context: ProviderAgentContext) {
      learnSessionId(agent.id, paseo, context);
    },
    cleanup: removeCompanion,
  };
}
