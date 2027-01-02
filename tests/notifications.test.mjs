import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { createNotifier } = await import("../server/notifications.ts");

// Keep notifications readable in a small desktop toast (roughly 3 lines).
const MAX_TITLE_CHARS = 40;
const MAX_BODY_CHARS = 110;

function makeNotifier() {
  const notifications = [];
  const notifier = createNotifier({
    notifications: {
      async send(notification) {
        notifications.push(notification);
        return { status: "sent", notificationId: `notification-${notifications.length}` };
      },
    },
  });
  return { notifier, notifications };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("fail-open notifications", { concurrency: false }, () => {
  test("open-before-error stays short, opens the agent, and is rate-limited", async () => {
    const { notifier, notifications } = makeNotifier();
    notifier.notifyFailOpenFailure("open-before-error", {
      cwd: "/tmp/notify-open-hook-error",
      agentId: " agent-1 ",
      provider: "opencode",
      classification: "unknown",
      skipReason: "open-before-error",
    });
    await flush();

    assert.equal(notifications.length, 1);
    const [notification] = notifications;
    assert.equal(notification.title, "claude-mem gate failed open");
    assert.equal(
      notification.body,
      "Agent open hook errored; filtering skipped, memory may be recorded. See plugin logs.",
    );
    assert.equal(notification.key, "fail-open-open-before-error");
    assert.deepEqual(notification.open, { type: "agent", agentId: "agent-1" });
    assert.ok(notification.title.length <= MAX_TITLE_CHARS);
    assert.ok(notification.body.length <= MAX_BODY_CHARS);

    notifier.notifyFailOpenFailure("open-before-error", {
      cwd: "/tmp/notify-open-hook-error",
      agentId: "agent-1",
    });
    await flush();
    assert.equal(notifications.length, 1, "same reason and cwd is rate-limited");
  });

  test("unknown classification and fallback stay short and omit unknown open targets", async () => {
    const { notifier, notifications } = makeNotifier();
    notifier.notifyFailOpenFailure("unknown-classification", {
      cwd: "/tmp/notify-unknown-classification",
      agentId: "agent-2",
    });
    notifier.notifyFailOpenFailure("custom-reason", {
      cwd: "/tmp/notify-custom-reason",
      agentId: "   ",
    });
    await flush();

    assert.equal(notifications.length, 2);
    const [unknown, fallback] = notifications;
    assert.equal(unknown.title, "claude-mem gate failed open");
    assert.equal(
      unknown.body,
      "Agent could not be classified; filtering skipped, memory may be recorded. See plugin logs.",
    );
    assert.equal(unknown.key, "fail-open-unknown-classification");
    assert.deepEqual(unknown.open, { type: "agent", agentId: "agent-2" });

    assert.equal(fallback.title, "claude-mem gate failed open");
    assert.equal(
      fallback.body,
      "Agent opened unfiltered; memory may be recorded. See plugin logs.",
    );
    assert.equal(fallback.key, "fail-open-custom-reason");
    assert.equal("open" in fallback, false, "blank agent id must not become an open target");

    for (const notification of notifications) {
      assert.ok(notification.title.length <= MAX_TITLE_CHARS);
      assert.ok(notification.body.length <= MAX_BODY_CHARS);
    }
  });
});
