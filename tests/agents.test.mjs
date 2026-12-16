import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { createAgentController } = await import("../server/agents.ts");

describe("agent open classification notifications", { concurrency: false }, () => {
  function makeController({ settings, providerIds }) {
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
      cleanupAll: async () => {},
    };
    const controller = createAgentController({
      registry: {
        get: () => undefined,
        recordEvent: () => false,
        persist: () => {},
        mergeSeed: () => false,
        size: () => 0,
        setSessionId: () => false,
        findBySessionId: () => undefined,
        findIdBySessionId: () => null,
        recentUnmappedCount: () => 0,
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
