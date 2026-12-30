import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { createAgentController } = await import("../server/agents.ts");
const { createRegistry } = await import("../server/registry.ts");

async function waitFor(predicate, message, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

describe("agent open classification notifications", { concurrency: false }, () => {
  function makeController({ settings, providerIds, registry }) {
    const notifications = [];
    const providerAdapter = {
      id: "opencode",
      companionCovered: () => true,
      syncForPluginDir: () => {},
      observeAgent: () => {},
      cleanup: async () => {},
    };
    const providers = {
      get: (id) => (providerIds.includes(id) ? providerAdapter : undefined),
      syncForPluginDir: () => {},
      observeAgent: () => {},
      cleanup: async () => {},
    };
    const controller = createAgentController({
      registry: registry ?? {
        get: () => undefined,
        recordEvent: () => false,
        markWorkspaceBackground: () => false,
        markInternal: () => false,
        markMappingPending: () => false,
        persist: () => {},
        mergeSeed: () => false,
        size: () => 0,
        setSessionId: () => false,
        findBySessionId: () => undefined,
        findIdBySessionId: () => null,
        recentPendingMappingCount: () => 0,
      },
      notifier: {
        notifyFailOpenFailure: (reason, detail) => notifications.push({ reason, detail }),
        sendPaseoNotification: async () => {},
      },
      readSettings: () => settings,
      providers,
    });
    return { controller, notifications };
  }

  function unknownRequest(provider) {
    return {
      agentId: "agent-unknown",
      provider,
      cwd: "/tmp/unknown-workspace",
      labels: undefined,
    };
  }

  test("unknown classification does not notify when both skip flags are off", async () => {
    const { controller, notifications } = makeController({
      settings: { skipObservations: false, skipContext: false },
      providerIds: ["opencode"],
    });
    await controller.classifyOpen(unknownRequest("opencode"), {});
    assert.equal(notifications.length, 0);
  });

  test("unknown classification does not notify for an unsupported provider", async () => {
    const { controller, notifications } = makeController({
      settings: { skipObservations: true, skipContext: true },
      providerIds: ["opencode"],
    });
    await controller.classifyOpen(unknownRequest("codex"), {});
    assert.equal(notifications.length, 0);
  });

  test("unknown classification notifies when flags and provider would enforce", async () => {
    const { controller, notifications } = makeController({
      settings: { skipObservations: true, skipContext: false },
      providerIds: ["opencode"],
    });
    await controller.classifyOpen(unknownRequest("opencode"), {});
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].reason, "unknown-classification");
  });
});

describe("derived agent provenance", { concurrency: false }, () => {
  const tempDirs = [];

  after(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  function makeController(settings = { skipObservations: true, skipContext: true }) {
    const dir = mkdtempSync(join(tmpdir(), "claude-mem-agents-test-"));
    tempDirs.push(dir);
    const registry = createRegistry(dir);
    const providerAdapter = {
      id: "opencode",
      companionCovered: () => true,
      syncForPluginDir: () => {},
      observeAgent: () => {},
      cleanup: async () => {},
    };
    const providers = {
      get: (id) => (id === "opencode" ? providerAdapter : undefined),
      syncForPluginDir: () => {},
      observeAgent: () => {},
      cleanup: async () => {},
    };
    const controller = createAgentController({
      registry,
      notifier: {
        notifyFailOpenFailure: () => {},
        sendPaseoNotification: async () => {},
      },
      readSettings: () => settings,
      providers,
    });
    return { controller, registry };
  }

  test("background workspace open is gated and survives raw background-false events", async () => {
    const { controller, registry } = makeController();
    const paseo = {
      workspaces: {
        ref: (id) => ({
          refresh: async () => ({ workspaceId: id, background: true }),
        }),
      },
    };
    await controller.classifyOpen(
      {
        agentId: "agent-bg",
        provider: "opencode",
        cwd: "/tmp/work",
        workspaceId: "wks_bg",
        labels: {},
        background: false,
        title: "Helper",
      },
      paseo,
    );
    const entry = registry.get("agent-bg");
    assert.equal(entry.background, true);
    assert.equal(entry.workspaceBackground, true);
    assert.equal(entry.parentAgentId, null);

    controller.recordAgent({
      id: "agent-bg",
      parentAgentId: null,
      background: false,
      labels: {},
    });
    assert.equal(registry.get("agent-bg").background, true);
    assert.equal(registry.get("agent-bg").workspaceBackground, true);
  });

  test("workspace lookup failure fails open", async () => {
    const { controller, registry } = makeController();
    const paseo = {
      workspaces: {
        ref: () => ({
          refresh: async () => {
            throw new Error("workspace unavailable");
          },
        }),
      },
    };
    await controller.classifyOpen(
      {
        agentId: "agent-root",
        provider: "opencode",
        cwd: "/tmp/work",
        workspaceId: "wks_missing",
        labels: {},
        background: false,
        title: "Root",
      },
      paseo,
    );
    const entry = registry.get("agent-root");
    assert.equal(entry.background, false);
    assert.equal(entry.workspaceBackground, false);
  });

  test("deferred probe detects an internal agent and maps its session", async () => {
    const { controller, registry } = makeController();
    let calls = 0;
    const paseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            calls += 1;
            if (calls === 1) return { agent: null };
            return {
              agent: {
                id: "agent-internal",
                internal: true,
                labels: {},
                runtimeInfo: { sessionId: "ses_internal" },
              },
            };
          },
        }),
      },
    };
    await controller.classifyOpen(
      {
        agentId: "agent-internal",
        provider: "opencode",
        cwd: "/tmp/work",
        labels: {},
        background: false,
        title: "Metadata helper",
      },
      paseo,
    );
    await waitFor(
      () =>
        registry.get("agent-internal")?.internal === true &&
        registry.get("agent-internal")?.sessionId === "ses_internal",
      "internal agent probe completed",
    );
    const entry = registry.get("agent-internal");
    assert.equal(entry.background, true);
    assert.equal(registry.findIdBySessionId("ses_internal"), "agent-internal");
  });

  test("deferred probe keeps a normal root ungated and confirms its session", async () => {
    const { controller, registry } = makeController();
    const paseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: {
              id: "agent-user-root",
              internal: false,
              labels: {},
              runtimeInfo: { sessionId: "ses_user_root" },
            },
          }),
        }),
      },
    };
    await controller.classifyOpen(
      {
        agentId: "agent-user-root",
        provider: "opencode",
        cwd: "/tmp/work",
        labels: {},
        background: false,
        title: "Branch name generator",
      },
      paseo,
    );
    await waitFor(
      () => registry.get("agent-user-root")?.sessionId === "ses_user_root",
      "root session mapping confirmed",
    );
    const entry = registry.get("agent-user-root");
    assert.equal(entry.background, false);
    assert.equal(entry.internal, false);
    assert.equal(entry.parentAgentId, null);
  });
});
