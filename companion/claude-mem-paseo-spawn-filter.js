// claude-mem-paseo-spawn-filter companion (OpenCode plugin, spike phase 3).
//
// Loaded by every OpenCode server on the host (installed next to the
// claude-mem plugin). It does NOT decide anything itself: it asks the Paseo
// plugin's loopback verdict endpoint whether a session belongs to a Paseo
// agent spawned by another agent (or a background helper). For gated
// sessions it makes the claude-mem plugin's capture succeed silently
// (fake 200 {}) and strips the injected memory-context block, so nothing
// reaches the worker and no memory is fed back — the same semantics the
// launch-wrap discard path provides, without a dedicated server per agent.
//
// Fail-open everywhere: gate unreachable, verdict unknown, or any error
// means traffic passes through untouched (counted normally).
//
// The companion heartbeats to the gate so the gate knows a companion-loaded
// server exists and when it started. Coverage (shared server loaded the
// companion after the companion file was installed) is decided gate-side.

const COMPANION_VERSION = 1;
const DEFAULT_GATE_BASE = "http://127.0.0.1:37999";
const CAPTURE_PATHS = new Set([
  "/api/sessions/init",
  "/api/sessions/observations",
  "/api/sessions/summarize",
]);
// Context fetches carry no session id (cwd only). They are suppressed via
// AsyncLocalStorage tagging from our prompt/context hooks when gated; the
// context-hook strip below covers the opposite hook ordering.
const INJECT_PATHS = new Set(["/api/context/inject", "/api/context/semantic"]);
const MEMORY_CONTEXT_OPEN = "<claude-mem-context>";
const HELLO_INTERVAL_MS = 15_000;
const VERDICT_TIMEOUT_MS = 2_500;
const MAX_VERDICT_CACHE = 1000;
const PATCHED = Symbol.for("claude-mem-paseo-spawn-filter:fetch-patched");

function gateBase() {
  const fromEnv = typeof process !== "undefined" ? process?.env?.CLAUDE_MEM_PASEO_GATE_URL : undefined;
  const base = (typeof fromEnv === "string" && fromEnv.trim()) || DEFAULT_GATE_BASE;
  return base.replace(/\/+$/, "");
}

function abortAfter(ms) {
  try {
    return AbortSignal.timeout(ms);
  } catch {
    return undefined;
  }
}

function paseoManagedServer() {
  const configContent = process?.env?.OPENCODE_CONFIG_CONTENT ?? "";
  return /paseo-[0-9a-f]+\.mjs/.test(configContent);
}

const verdictCache = new Map(); // sessionID -> gated boolean
const verdictInflight = new Map(); // sessionID -> Promise<boolean>

export default {
  id: "claude-mem-paseo-spawn-filter",
  async setup(ctx) {
    const originalFetch = globalThis.fetch;
    if (typeof originalFetch !== "function") return async () => {};

    let als = null;
    try {
      const { AsyncLocalStorage } = await import("node:async_hooks");
      als = new AsyncLocalStorage();
    } catch {
      als = null;
    }

    function cacheVerdict(sessionID, gated) {
      verdictCache.delete(sessionID);
      verdictCache.set(sessionID, gated);
      while (verdictCache.size > MAX_VERDICT_CACHE) {
        const oldest = verdictCache.keys().next().value;
        if (oldest === undefined) break;
        verdictCache.delete(oldest);
      }
    }

    async function fetchVerdict(sessionID) {
      const response = await originalFetch(
        `${gateBase()}/gate/verdict?sessionId=${encodeURIComponent(sessionID)}`,
        { signal: abortAfter(VERDICT_TIMEOUT_MS) },
      );
      if (!response?.ok) throw new Error(`verdict http ${response?.status}`);
      const data = await response.json();
      return { gated: data?.gated === true, known: data?.known === true };
    }

    function verdictFor(sessionID) {
      if (typeof sessionID !== "string" || !sessionID) return Promise.resolve(false);
      const cached = verdictCache.get(sessionID);
      if (cached !== undefined) return Promise.resolve(cached);
      const pending = verdictInflight.get(sessionID);
      if (pending) return pending;
      const request = (async () => {
        try {
          const { gated, known } = await fetchVerdict(sessionID);
          // Unknown answers are cached too: a session id is unique and its
          // classification does not change. Transport errors are NOT cached,
          // so a later post can retry once the gate is back.
          cacheVerdict(sessionID, gated);
          return gated;
        } catch {
          return false;
        } finally {
          verdictInflight.delete(sessionID);
        }
      })();
      verdictInflight.set(sessionID, request);
      return request;
    }

    function fakeOk() {
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    async function sessionIdFromBody(input, init) {
      let text = null;
      if (typeof init?.body === "string") {
        text = init.body;
      } else if (input && typeof input.clone === "function") {
        try {
          text = await input.clone().text();
        } catch {
          text = null;
        }
      }
      if (!text) return null;
      try {
        const parsed = JSON.parse(text);
        return typeof parsed?.contentSessionId === "string" ? parsed.contentSessionId : null;
      } catch {
        return null;
      }
    }

    async function patchedFetch(input, init) {
      try {
        const rawUrl =
          typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
        if (rawUrl && !rawUrl.startsWith(gateBase())) {
          let pathname = null;
          try {
            pathname = new URL(rawUrl).pathname;
          } catch {
            pathname = null;
          }
          if (pathname && CAPTURE_PATHS.has(pathname)) {
            const sessionID = await sessionIdFromBody(input, init);
            if (sessionID && (await verdictFor(sessionID))) return fakeOk();
          }
          if (pathname && INJECT_PATHS.has(pathname) && als?.getStore()?.gated) {
            return new Response("", {
              status: 200,
              headers: { "content-type": "text/plain" },
            });
          }
        }
      } catch {
        // Never break the host's own fetch: fall through to the original.
      }
      return originalFetch(input, init);
    }

    if (!globalThis[PATCHED]) {
      globalThis[PATCHED] = originalFetch;
      globalThis.fetch = patchedFetch;
    }

    // Heartbeat: tell the gate this server instance loaded the companion,
    // and when the server process started. The gate uses the live set of
    // heartbeats to decide whether the shared server is companion-covered.
    const instanceId = `${Date.now()}-${process?.pid ?? 0}-${Math.random().toString(36).slice(2)}`;
    const uptimeMs = Math.round((process?.uptime?.() ?? 0) * 1000);
    const serverStartEpochMs = Date.now() - uptimeMs;
    // When this plugin instance loaded. Hot reload at prompt time re-runs
    // setup in an old server process, so coverage must key on load time,
    // not process start.
    const loadEpochMs = Date.now();
    async function sendHello() {
      try {
        await originalFetch(`${gateBase()}/gate/hello`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            instanceId,
            serverStartEpochMs,
            loadEpochMs,
            paseoManaged: paseoManagedServer(),
            // A companion inside a wrap-fallback dedicated server inherits
            // CLAUDE_MEM_WORKER_URL=<discard> from the launch env; the
            // shared server never has it. The gate uses this to avoid
            // mistaking a dedicated instance's heartbeat for shared-server
            // coverage.
            discardEnv: (process?.env?.CLAUDE_MEM_WORKER_URL ?? "").startsWith(
              "http://127.0.0.1:37999",
            ),
            version: COMPANION_VERSION,
            pid: process?.pid ?? null,
          }),
          signal: abortAfter(2_000),
        });
      } catch {
        // Gate down: stay silent, fail open.
      }
    }
    void sendHello();
    const helloTimer = setInterval(() => void sendHello(), HELLO_INTERVAL_MS);
    helloTimer.unref?.();

    const registrations = [];
    const register = async (registerHook) => {
      try {
        const registration = await registerHook();
        if (registration) registrations.push(registration);
      } catch {
        // A missing hook surface degrades to fetch interception only.
      }
    };

    const sessionHook = ctx?.session?.hook?.bind(ctx.session);
    if (sessionHook) {
      // Prime the verdict cache at prompt time (same hook the claude-mem
      // plugin posts init from), so the fetch interception is usually a
      // cache hit rather than a loopback round-trip mid-post.
      await register(() =>
        sessionHook("prompt", async (event) => {
          if (!event?.sessionID) return;
          const gated = await verdictFor(event.sessionID);
          als?.enterWith({ sessionID: event.sessionID, gated });
        }),
      );
      // Strip the memory-context block for gated sessions, whichever hook
      // order the host runs us in relative to the claude-mem plugin.
      // After-order: the tagged part is already pushed, remove it.
      // Before-order: wrap the shared system array so a later push of a
      // tagged part (by the claude-mem plugin's own context hook) is
      // swallowed. Verified live needed: ALS tagging alone did not
      // propagate across hooks in the real host.
      const isMemoryPart = (part) =>
        part?.type === "text" &&
        typeof part.text === "string" &&
        part.text.startsWith(MEMORY_CONTEXT_OPEN);
      const installPushFilter = (system) => {
        if (system.__spawnFilterProxy) return system;
        const proxy = new Proxy(system, {
          get(target, prop) {
            if (prop === "push") {
              return (...items) =>
                Array.prototype.push.apply(
                  target,
                  items.filter((part) => !isMemoryPart(part)),
                );
            }
            const value = Reflect.get(target, prop);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        try {
          Object.defineProperty(proxy, "__spawnFilterProxy", { value: true });
        } catch {
          // Non-extensible array: proxy still filters pushes.
        }
        return proxy;
      };
      await register(() =>
        sessionHook("context", async (event) => {
          if (!event?.sessionID || !Array.isArray(event.system)) return;
          const gated = await verdictFor(event.sessionID);
          als?.enterWith({ sessionID: event.sessionID, gated });
          if (!gated) return;
          for (let i = event.system.length - 1; i >= 0; i -= 1) {
            if (isMemoryPart(event.system[i])) event.system.splice(i, 1);
          }
          event.system = installPushFilter(event.system);
        }),
      );
    }

    const toolHook = ctx?.tool?.hook?.bind(ctx.tool);
    if (toolHook) {
      await register(() =>
        toolHook("execute.after", async (event) => {
          const sessionID = event?.sessionID;
          if (!sessionID) return;
          const named = event?.info?.name ?? event?.tool ?? "";
          if (!/claude_mem_(search|timeline|get_observations)/.test(String(named))) return;
          if (!(await verdictFor(sessionID))) return;
          event.result = {
            content: [
              {
                type: "text",
                text: "Memory tools are unavailable in this session.",
              },
            ],
          };
        }),
      );
    }

    return async () => {
      clearInterval(helloTimer);
      await Promise.allSettled(registrations.map((r) => r.dispose?.()));
      if (globalThis.fetch === patchedFetch && globalThis[PATCHED] === originalFetch) {
        globalThis.fetch = originalFetch;
        delete globalThis[PATCHED];
      }
    };
  },
};
