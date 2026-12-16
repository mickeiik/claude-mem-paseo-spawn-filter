import { homedir } from "node:os";
import { join } from "node:path";

const TAG = "[claude-mem-paseo-spawn-filter]";
export const PLUGIN_ID = "claude-mem-paseo-spawn-filter";
export const PARENT_LABEL = "paseo.parent-agent-id";
export const DISCARD_HOST = "127.0.0.1";
export const DISCARD_PORT = 37999;
export const GATE_MODE: "log-only" | "enabled" = "enabled";
export const HEARTBEAT_TTL_MS = 45_000;

export function log(label: string, obj: unknown) {
  try {
    console.log(`${TAG} ${label}`, JSON.stringify(obj));
  } catch {
    console.log(`${TAG} ${label}`, "{}");
  }
}

export function short(value: unknown, limit = 90): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parentFromLabels(labels: unknown): string | null {
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) return null;
  return normalizeId((labels as Record<string, unknown>)[PARENT_LABEL]);
}

export function usableLabels(labels: unknown): labels is Record<string, unknown> {
  return Boolean(labels) && typeof labels === "object" && !Array.isArray(labels);
}

export function pluginDataDir(): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", PLUGIN_ID);
}

export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ kind: "value"; value: T } | { kind: "timeout" } | { kind: "error"; error: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ kind: "timeout" });
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ kind: "value", value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ kind: "error", error: errorText(error) });
      },
    );
  });
}
