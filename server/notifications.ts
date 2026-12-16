import type { PluginServerContext } from "@getpaseo/plugin/server";
import { errorText, log } from "./shared";

const FAIL_OPEN_NOTIFY_WINDOW_MS = 300_000;
const FAIL_OPEN_NOTIFY_MAX_ENTRIES = 200;

const FAIL_OPEN_NOTIFICATION_TEXT: Record<string, { title: string; body: string }> = {
  "launchwrap-unknown": {
    title: "claude-mem gate failed open: launch capability unknown",
    body: "A spawned or background agent opened without the claude-mem gate because its provider's launch-wrap capability is unknown. Its claude-mem traffic may be recorded. Check Paseo and provider integration logs and versions.",
  },
  "launchwrap-unsupported": {
    title: "claude-mem gate failed open: provider cannot wrap launches",
    body: "A spawned or background agent opened without the claude-mem gate because its provider does not support launchWrap. Its claude-mem traffic may be recorded. Check Paseo and provider integration logs and versions.",
  },
  "discard-not-listening": {
    title: "claude-mem gate failed open: discard listener unavailable",
    body: "A spawned or background agent opened without the claude-mem gate because the local discard listener is not listening. Its claude-mem traffic may be recorded. Check Paseo and provider integration logs and versions.",
  },
  "plugin-dir-unavailable": {
    title: "claude-mem gate failed open: plugin wrapper unavailable",
    body: "A spawned or background agent opened without the claude-mem gate because the plugin directory or wrapper.sh was unavailable. Its claude-mem traffic may be recorded. Check Paseo and provider integration logs and versions.",
  },
  "open-before-error": {
    title: "claude-mem gate failed open: open hook error",
    body: "agent.open.before threw while classifying a Paseo agent, so the open proceeded unchanged (fail-open). Its claude-mem traffic may be recorded. Check Paseo and provider integration logs and versions.",
  },
  "unknown-classification": {
    title: "claude-mem gate failed open: agent classification unknown",
    body: "An agent open could not be classified (no usable labels, registry entry, or snapshot), so it proceeded unchanged (fail-open). Its claude-mem traffic may be recorded. Check Paseo and provider integration logs and versions.",
  },
};

export function createNotifier(server: PluginServerContext) {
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
        body: "A spawned or background agent opened without the claude-mem gate (fail-open). Its claude-mem traffic may be recorded. Check Paseo and provider integration logs and versions.",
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

  return { sendPaseoNotification, notifyFailOpenFailure };
}

export type Notifier = ReturnType<typeof createNotifier>;
