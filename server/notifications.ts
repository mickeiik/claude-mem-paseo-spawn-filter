import type {
  PluginNotificationSendInput,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { errorText, log } from "./shared";

const FAIL_OPEN_NOTIFY_WINDOW_MS = 300_000;
const FAIL_OPEN_NOTIFY_MAX_ENTRIES = 200;

// Desktop notifications truncate long text and dismiss quickly. Keep titles
// and bodies short enough to read at a glance; full details live in the plugin
// logs (see README Notifications).
const FAIL_OPEN_NOTIFICATION_TITLE = "claude-mem gate failed open";
const FAIL_OPEN_NOTIFICATION_BODY: Record<string, string> = {
  "open-before-error":
    "Agent open hook errored; filtering skipped, memory may be recorded. See plugin logs.",
  "unknown-classification":
    "Agent could not be classified; filtering skipped, memory may be recorded. See plugin logs.",
};
const FAIL_OPEN_FALLBACK_BODY =
  "Agent opened unfiltered; memory may be recorded. See plugin logs.";

type PaseoNotification = PluginNotificationSendInput & { key: string };

export function createNotifier(server: PluginServerContext) {
  // --- Notifications (non-blocking, never throw) ---------------------------------
  // Sends through the host's notification surface and logs the outcome. Failure
  // to notify must never affect filtering or an agent open.
  async function sendPaseoNotification(
    notification: PaseoNotification,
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
      const body = FAIL_OPEN_NOTIFICATION_BODY[reason] ?? FAIL_OPEN_FALLBACK_BODY;
      const agentId =
        typeof detail.agentId === "string" && detail.agentId.trim().length > 0
          ? detail.agentId.trim()
          : null;
      void sendPaseoNotification(
        {
          title: FAIL_OPEN_NOTIFICATION_TITLE,
          body,
          key: `fail-open-${reason}`,
          // Opening the affected agent is more useful than a no-op focus.
          ...(agentId ? { open: { type: "agent" as const, agentId } } : {}),
        },
        {
          kind: "fail-open",
          reason,
          cwd,
          agentId,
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

  return { sendPaseoNotification, notifyFailOpenFailure };
}

export type Notifier = ReturnType<typeof createNotifier>;
