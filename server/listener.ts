import { createServer, type Server } from "node:http";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { Registry } from "./registry";
import { DISCARD_HOST, DISCARD_PORT, errorText, log, normalizeId } from "./shared";

const VERDICT_WAIT_MS = 1_500;

export type DiscardState = { ready: boolean; hits: number; lastError: string | null };

export type Heartbeat = {
  serverStartEpochMs: number;
  loadEpochMs: number;
  lastSeenAt: number;
  paseoManaged: boolean;
  discardEnv: boolean;
};

export function createGateListener(options: { registry: Registry; dataDir: string }) {
  const { registry, dataDir } = options;

  // --- Loopback listener: discard sink + companion verdict/hello routes -------
  // The discard sink serves the wrap+env fallback (OpenCode before the
  // companion is loaded, and the generic fallback when it applies). The
  // /gate/* routes serve the OpenCode companion (the only current consumer):
  // verdicts keyed by OpenCode session id, and heartbeats that prove which
  // server instances have the companion loaded.
  const discardState: DiscardState = { ready: false, hits: 0, lastError: null };
  const heartbeats = new Map<string, Heartbeat>();
  let discardServer: Server | null = null;

  async function handleVerdict(sessionId: string) {
    const deadline = Date.now() + VERDICT_WAIT_MS;
    for (;;) {
      const entry = registry.findBySessionId(sessionId);
      if (entry) {
        const gated = entry.parentAgentId !== null || entry.background;
        log("companion.verdict", { sessionId, gated });
        // agentId is stable across session-id changes (reload after
        // detach): the companion keys buffered suppressed posts by it and
        // flushes them when the verdict flips to not-gated.
        return { gated, known: true, agentId: registry.findIdBySessionId(sessionId) };
      }
      if (registry.recentUnmappedCount() === 0 || Date.now() >= deadline) {
        return { gated: false, known: false };
      }
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
  }

  // Shared secret for /gate/* routes: the companion reads the same token
  // file (plugin data dir, 0600, same user). The discard sink itself stays
  // unauthenticated: wrap-fallback servers post there with no credential
  // path available, and a fake discard post achieves nothing.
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
      const url = new URL(req.url ?? "/", `http://${DISCARD_HOST}:${DISCARD_PORT}`);
      if (url.pathname.startsWith("/gate/")) {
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
          if (instanceId && typeof serverStart === "number" && Number.isFinite(serverStart)) {
            heartbeats.set(instanceId, {
              serverStartEpochMs: serverStart,
              loadEpochMs:
                typeof body.loadEpochMs === "number" && Number.isFinite(body.loadEpochMs)
                  ? body.loadEpochMs
                  : serverStart,
              lastSeenAt: Date.now(),
              paseoManaged: body.paseoManaged === true,
              discardEnv: body.discardEnv === true,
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
      discardState.hits += 1;
      if (discardState.hits <= 20 || discardState.hits % 100 === 0) {
        log("discard.hit", { method: req.method ?? null, path: req.url ?? null, hits: discardState.hits });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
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
  // silently disable the whole filter for this instance's life. Retry
  // with backoff until disposed; a fresh server object per attempt.
  let discardDisposed = false;
  let discardRetryTimer: NodeJS.Timeout | null = null;
  let discardAttempts = 0;

  function scheduleDiscardRetry() {
    if (discardDisposed) return;
    const wait = Math.min(500 * 2 ** discardAttempts, 5_000);
    discardAttempts += 1;
    discardRetryTimer = setTimeout(startDiscardListener, wait);
    discardRetryTimer.unref?.();
  }

  function startDiscardListener() {
    if (discardDisposed) return;
    discardServer = createServer((req, res) => {
      void handleGateRequest(req, res);
    });
    discardServer.on("error", (error) => {
      discardState.ready = false;
      discardState.lastError = errorText(error);
      log("discard.error", {
        host: DISCARD_HOST,
        port: DISCARD_PORT,
        attempt: discardAttempts,
        error: discardState.lastError,
      });
      // Close the failed server before retrying so a post-listen error
      // cannot leave a competing socket bound to the same port.
      try {
        discardServer?.close(() => {});
      } catch {
        // Already closed.
      }
      scheduleDiscardRetry();
    });
    discardServer.listen(DISCARD_PORT, DISCARD_HOST, () => {
      discardAttempts = 0;
      discardState.ready = true;
      log("discard.listening", { url: `http://${DISCARD_HOST}:${DISCARD_PORT}` });
    });
  }

  function start() {
    try {
      startDiscardListener();
    } catch (error) {
      discardState.lastError = errorText(error);
      log("discard.error", { host: DISCARD_HOST, port: DISCARD_PORT, error: discardState.lastError });
      scheduleDiscardRetry();
    }
  }

  function isListening(): boolean {
    return discardState.ready && Boolean(discardServer);
  }

  async function dispose() {
    discardDisposed = true;
    if (discardRetryTimer) clearTimeout(discardRetryTimer);
    try {
      (discardServer as any)?.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        if (!discardServer) return resolve();
        const timer = setTimeout(resolve, 2_000);
        try {
          discardServer.close(() => {
            clearTimeout(timer);
            resolve();
          });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    } catch (error) {
      log("discard.close_failed", { error: errorText(error) });
    }
  }

  return { discardState, heartbeats, start, isListening, dispose };
}

export type GateListener = ReturnType<typeof createGateListener>;
