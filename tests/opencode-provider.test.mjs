import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { createOpenCodeProvider } = await import("../server/providers/opencode.ts");
const { createRegistry } = await import("../server/registry.ts");

describe("opencode provider coverage", { concurrency: false }, () => {
  let tempDir;
  let repoDir;
  let configDir;
  let oldConfigDir;
  let companionSource;
  const notifications = [];

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), "claude-mem-provider-test-"));
    repoDir = join(tempDir, "plugin");
    configDir = join(tempDir, "opencode-config");
    mkdirSync(join(repoDir, "companion"), { recursive: true });
    companionSource = "export default { id: \"claude-mem-paseo-spawn-filter\" };\n";
    writeFileSync(join(repoDir, "companion", "claude-mem-paseo-spawn-filter.js"), companionSource);
    oldConfigDir = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = configDir;
  });

  after(() => {
    if (oldConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = oldConfigDir;
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  function makeProvider(heartbeats, pluginDir = repoDir) {
    return createOpenCodeProvider({
      pluginDir: {
        getPluginDir: () => pluginDir,
        resolvePluginDir: async () => pluginDir,
      },
      heartbeats,
      sendPaseoNotification: async (notification, meta) => {
        notifications.push({ notification, meta });
      },
    });
  }

  test("companionCovered scopes load epochs per target directory", () => {
    const heartbeats = new Map();
    const provider = makeProvider(heartbeats);
    const dest = join(configDir, "plugins", "claude-mem-paseo-spawn-filter.js");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, companionSource);
    const fileMtime = statSync(dest).mtimeMs;
    const now = Date.now();
    const dirA = "/tmp/provider-dir-a";
    const dirB = "/tmp/provider-dir-b";

    heartbeats.set("filled", {
      serverStartEpochMs: now - 1000,
      loadEpochMs: fileMtime + 1000,
      lastSeenAt: now,
      paseoManaged: true,
      directories: [dirA, dirB],
      directoryLoadEpochs: { [dirA]: fileMtime - 1000, [dirB]: fileMtime + 1000 },
    });
    assert.equal(provider.companionCovered(dirA), false, "stale per-directory load stays uncovered");
    assert.equal(provider.companionCovered(dirB), true, "fresh per-directory load is covered");

    heartbeats.set("legacy", {
      serverStartEpochMs: now - 1000,
      loadEpochMs: fileMtime + 1000,
      lastSeenAt: now,
      paseoManaged: true,
      directories: [dirA],
    });
    assert.equal(provider.companionCovered(dirA), true, "legacy heartbeat falls back to loadEpochMs");

    heartbeats.clear();
    heartbeats.set("expired", {
      serverStartEpochMs: now - 1000,
      loadEpochMs: fileMtime + 1000,
      lastSeenAt: now - 60_000,
      paseoManaged: true,
      directories: [dirA],
      directoryLoadEpochs: { [dirA]: fileMtime + 1000 },
    });
    assert.equal(provider.companionCovered(dirA), false, "expired heartbeat is not coverage");
  });

  test("companion coverage failure sends a short notification", async () => {
    const dest = join(configDir, "plugins", "claude-mem-paseo-spawn-filter.js");
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, companionSource);
    notifications.length = 0;
    const provider = makeProvider(new Map());
    const cwd = "/tmp/provider-notify-cwd";

    const covered = await provider.tryRefreshCover(cwd, {});
    assert.equal(covered, false);
    assert.equal(notifications.length, 1);
    const [{ notification, meta }] = notifications;
    assert.equal(notification.title, "OpenCode companion is not loading");
    assert.equal(
      notification.body,
      "claude-mem spawn filter is inactive until the companion loads. See Paseo plugin logs.",
    );
    assert.equal(notification.key, "companion-not-loading");
    assert.equal(notification.open, undefined);
    assert.ok(notification.title.length <= 40);
    assert.ok(notification.body.length <= 110);
    assert.equal(meta.kind, "companion-not-loading");
    assert.equal(meta.cwd, cwd);
  });

  test("ensureCompanionFile cache recovers after the destination is deleted", async () => {
    const dest = join(configDir, "plugins", "claude-mem-paseo-spawn-filter.js");
    rmSync(dest, { force: true });
    const heartbeats = new Map();
    const provider = makeProvider(heartbeats);
    provider.onPluginDirResolved(repoDir);
    const deadline = Date.now() + 2_000;
    while (!existsSync(dest) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(existsSync(dest), true, "initial companion installed");
    assert.equal(readFileSync(dest, "utf8"), companionSource);
    await new Promise((resolve) => setTimeout(resolve, 20));

    unlinkSync(dest);
    const cwd = "/tmp/provider-recovery-workspace";
    const farFuture = Date.now() + 30_000;
    heartbeats.set("recovered", {
      serverStartEpochMs: Date.now() - 1000,
      loadEpochMs: farFuture,
      lastSeenAt: Date.now(),
      paseoManaged: true,
      directories: [cwd],
      directoryLoadEpochs: { [cwd]: farFuture },
    });
    let refreshed = 0;
    const covered = await provider.tryRefreshCover(cwd, {
      providers: {
        refresh: async () => {
          refreshed += 1;
          return {};
        },
      },
    });
    assert.equal(covered, true, "coverage proven after recovery");
    assert.equal(refreshed, 1);
    assert.equal(existsSync(dest), true, "deleted companion was reinstalled");
    assert.equal(readFileSync(dest, "utf8"), companionSource);
    console.log("PASS ensureCompanionFile recovery");
  });

  test("observeAgent remaps a changed session id and preserves the old alias", async () => {
    const dir = mkdtempSync(join(tempDir, "registry-"));
    const registry = createRegistry(dir);
    registry.recordEvent("agent-remap", "parent-1", false);
    registry.setSessionId("agent-remap", "ses_old");
    const heartbeats = new Map();
    const provider = makeProvider(heartbeats);
    provider.observeAgent(
      { id: "agent-remap" },
      {},
      {
        registry,
        lookupSnapshot: async () => ({ info: { sessionId: "ses_new" } }),
      },
    );
    const deadline = Date.now() + 1_000;
    while (registry.get("agent-remap")?.sessionId !== "ses_new" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(registry.get("agent-remap").sessionId, "ses_new");
    assert.deepEqual(registry.get("agent-remap").previousSessionIds, ["ses_old"]);
    assert.equal(registry.findBySessionId("ses_old"), registry.get("agent-remap"));
    assert.equal(registry.findBySessionId("ses_new"), registry.get("agent-remap"));
  });
});
