import { createServer, type Server } from "node:http";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { ClaudeMemSubagentSettings } from "./claude-mem-settings";
import type { Registry } from "./registry";
import { GATE_HOST, GATE_PORT, errorText, log, normalizeId } from "./shared";

const VERDICT_WAIT_MS = 1_500;

export type Heartbeat = {
  serverStartEpochMs: number;
  loadEpochMs: number;
  lastSeenAt: number;
  paseoManaged: boolean;
  directories: string[];
  directoryLoadEpochs?: Record<string, number>;
};

export type VerdictRegistry = Pick<
  Registry,
  "findBySessionId" | "findIdBySessionId" | "recentPendingMappingCount"
>;

export type Verdict = {
  gated: boolean;
  known: boolean;
  agentId?: string | null;
  skipObservations?: boolean;
  skipContext?: boolean;
};

// Resolve one session verdict from the current registry entry and claude-mem's
// effective settings. Pure enough for direct tests; reads settings per request
// so claude-mem settings changes apply without reloading the Paseo plugin.
export async function resolveVerdict(
  sessionId: string,
  options: {
    registry: VerdictRegistry;
    readSettings: () => ClaudeMemSubagentSettings;
    deadlineMs?: number;
    logVerdict?: boolean;
  },
): Promise<Verdict> {
  const deadline = Date.now() + (options.deadlineMs ?? VERDICT_WAIT_MS);
  for (;;) {
    const entry = options.registry.findBySessionId(sessionId);
    if (entry) {
      const gated = entry.parentAgentId !== null || entry.background;
      const settings = options.readSettings();
      const verdict = {
        gated,
        known: true,
        agentId: options.registry.findIdBySessionId(sessionId),
        skipObservations: settings?.skipObservations === true,
        skipContext: settings?.skipContext === true,
      };
      if (options.logVerdict !== false) {
        log("companion.verdict", {
          sessionId,
          gated,
          skipObservations: verdict.skipObservations,
          skipContext: verdict.skipContext,
        });
      }
      // agentId is stable across session-id changes (reload after detach):
      // the companion keys buffered suppressed posts by it and flushes them
      // when capture is allowed again.
      return verdict;
    }
    if (options.registry.recentPendingMappingCount() === 0 || Date.now() >= deadline) {
      return { gated: false, known: false };
    }
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
}

function normalizeDirectory(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

export function createGateListener(options: {
  registry: Registry;
  dataDir: string;
  readSettings: () => ClaudeMemSubagentSettings;
}) {
  const { registry, dataDir, readSettings } = options;

  // --- Loopback listener: OpenCode companion verdict/hello routes -----------
  // The /gate/* routes serve the OpenCode companion: verdicts keyed by OpenCode
  // session id (with the effective claude-mem subagent skip flags), and
  // heartbeats that prove which server instances/directories have the
  // companion loaded.
  const heartbeats = new Map<string, Heartbeat>();
  let gateServer: Server | null = null;

  async function handleVerdict(sessionId: string) {
    return resolveVerdict(sessionId, { registry, readSettings });
  }

  // Shared secret for /gate/* routes: the companion reads the same token file
  // (plugin data dir, 0600, same user).
  function ensureGateToken(dir: string): string {
    const file = join(dir, "gate-token");
    try {
      const existing = readFileSync(file, "utf8").trim();
      if (/^[A-Za-z0-9_-]{43}$/.test(existing)) {
        try {
          chmodSync(file, 0o600);
        } catch {
          // Best-effort tightening only.
        }
        return existing;
      }
    } catch {
      // Missing/unreadable: (re)generate below.
    }
    const token = randomBytes(32).toString("base64url");
    try {
      mkdirSync(dir, { recursive: true });
      const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(temp, token, { mode: 0o600, flag: "wx" });
      renameSync(temp, file);
    } catch (error) {
      log("gate.token_write_failed", { error: errorText(error) });
    }
    return token;
  }
  const gateToken = ensureGateToken(dataDir);
  const gateTokenBuf = Buffer.from(gateToken);

  async function handleGateRequest(req: any, res: any) {
    try {
      const url = new URL(req.url ?? "/", `http://${GATE_HOST}:${GATE_PORT}`);
      if (!url.pathname.startsWith("/gate/")) {
        req.resume();
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      const presented = req.headers?.["x-gate-token"];
      const presentedBuf = typeof presented === "string" ? Buffer.from(presented) : null;
      const valid =
        presentedBuf !== null &&
        presentedBuf.length === gateTokenBuf.length &&
        timingSafeEqual(presentedBuf, gateTokenBuf);
      if (!valid) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (url.pathname === "/gate/verdict") {
        const verdict = await handleVerdict(url.searchParams.get("sessionId") ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(verdict));
        return;
      }
      if (url.pathname === "/gate/hello" && req.method === "POST") {
        const chunks: Buffer[] = [];
        let size = 0;
        const helloDeadline = Date.now() + 2_000;
        for await (const chunk of req) {
          if (Date.now() > helloDeadline) throw new Error("hello body timeout");
          size += (chunk as Buffer).length;
          if (size <= 8192) chunks.push(chunk as Buffer);
        }
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
          const instanceId = normalizeId(body.instanceId);
          const serverStart = body.serverStartEpochMs;
          const directories = Array.isArray(body.directories)
            ? [
                ...new Set(
                  body.directories
                    .map((value) => normalizeDirectory(value))
                    .filter((value): value is string => value !== null),
                ),
              ].slice(0, 64)
            : [];
          const directoryLoadEpochs: Record<string, number> = {};
          if (
            body.directoryLoadEpochs &&
            typeof body.directoryLoadEpochs === "object" &&
            !Array.isArray(body.directoryLoadEpochs)
          ) {
            let count = 0;
            for (const [directory, epoch] of Object.entries(
              body.directoryLoadEpochs as Record<string, unknown>,
            )) {
              if (count >= 64) break;
              const normalized = normalizeDirectory(directory);
              if (
                normalized &&
                directories.includes(normalized) &&
                typeof epoch === "number" &&
                Number.isFinite(epoch)
              ) {
                directoryLoadEpochs[normalized] = epoch;
                count += 1;
              }
            }
          }
          if (instanceId && typeof serverStart === "number" && Number.isFinite(serverStart)) {
            heartbeats.set(instanceId, {
              serverStartEpochMs: serverStart,
              loadEpochMs:
                typeof body.loadEpochMs === "number" && Number.isFinite(body.loadEpochMs)
                  ? body.loadEpochMs
                  : serverStart,
              lastSeenAt: Date.now(),
              paseoManaged: body.paseoManaged === true,
              directories,
              directoryLoadEpochs,
            });
          }
        } catch {
          // Malformed hello: still answer 200 {}, companion ignores it.
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      req.resume();
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end("{}");
    } catch {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    }
  }

  // Single-shot bind is not enough: a reload race (EADDRINUSE) would
  // silently disable companion verdicts for this instance's life. Retry
  // with backoff until disposed; a fresh server object per attempt.
  let gateDisposed = false;
  let gateRetryTimer: NodeJS.Timeout | null = null;
  let gateAttempts = 0;

  function scheduleGateRetry() {
    if (gateDisposed) return;
    const wait = Math.min(500 * 2 ** gateAttempts, 5_000);
    gateAttempts += 1;
    gateRetryTimer = setTimeout(startGateListener, wait);
    gateRetryTimer.unref?.();
  }

  function startGateListener() {
    if (gateDisposed) return;
    gateServer = createServer((req, res) => {
      void handleGateRequest(req, res);
    });
    gateServer.on("error", (error) => {
      log("gate.error", {
        host: GATE_HOST,
        port: GATE_PORT,
        attempt: gateAttempts,
        error: errorText(error),
      });
      // Close the failed server before retrying so a post-listen error
      // cannot leave a competing socket bound to the same port.
      try {
        gateServer?.close(() => {});
      } catch {
        // Already closed.
      }
      scheduleGateRetry();
    });
    gateServer.listen(GATE_PORT, GATE_HOST, () => {
      gateAttempts = 0;
      log("gate.listening", { url: `http://${GATE_HOST}:${GATE_PORT}` });
    });
  }

  function start() {
    try {
      startGateListener();
    } catch (error) {
      log("gate.error", { host: GATE_HOST, port: GATE_PORT, error: errorText(error) });
      scheduleGateRetry();
    }
  }

  async function dispose() {
    gateDisposed = true;
    if (gateRetryTimer) clearTimeout(gateRetryTimer);
    try {
      (gateServer as any)?.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        if (!gateServer) return resolve();
        const timer = setTimeout(resolve, 2_000);
        try {
          gateServer.close(() => {
            clearTimeout(timer);
            resolve();
          });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    } catch (error) {
      log("gate.close_failed", { error: errorText(error) });
    }
  }

  return { heartbeats, start, dispose };
}

export type GateListener = ReturnType<typeof createGateListener>;
