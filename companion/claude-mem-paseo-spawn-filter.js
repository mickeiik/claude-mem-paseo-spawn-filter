// claude-mem-paseo-spawn-filter companion (OpenCode plugin).
//
// Loaded by every OpenCode server on the host (installed next to the
// claude-mem plugin). It does NOT decide anything itself: it asks the Paseo
// plugin's loopback verdict endpoint whether a session belongs to a Paseo
// agent spawned by another agent (or a background helper). For gated
// sessions it makes the claude-mem plugin's capture succeed silently
// (fake 200 {}) and strips injected memory-context blocks from system
// prompts and user messages, so nothing reaches the worker and no memory
// is fed back — the same semantics the
// launch-wrap discard path provides, without a dedicated server per agent.
// Suppressed posts are buffered (bounded, per agent): if the verdict flips
// to not-gated (detach + reload), the buffer flushes to the worker in
// order, so the gated first turn is not lost. A buffer that never flips
// expires silently, exactly like discarding.
//
// Fail-open everywhere: gate unreachable, verdict unknown, or any error
// means traffic passes through untouched (counted normally).
//
// The companion heartbeats to the gate so the gate knows a companion-loaded
// server exists and when it started. Coverage (shared server loaded the
// companion after the companion file was installed) is decided gate-side.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const COMPANION_VERSION = 1;
const PLUGIN_ID = "claude-mem-paseo-spawn-filter";
const DEFAULT_GATE_BASE = "http://127.0.0.1:37999";
const CAPTURE_PATHS = new Set([
  "/api/sessions/init",
  "/api/sessions/observations",
  "/api/sessions/summarize",
]);
// Context fetches carry no session id (cwd only), so they are not
// fetch-filtered; the context-hook strip/proxy below keeps memory blocks
// out of gated system prompts and user messages.
const MEMORY_CONTEXT_OPEN = "<claude-mem-context>";
// Match a complete block plus the up-to-two newlines claude-mem inserts as a
// separator when appending to string content, so user whitespace is preserved.
const MEMORY_CONTEXT_BLOCK_RE = /(?:\r?\n){0,2}<claude-mem-context>[\s\S]*?<\/claude-mem-context>/g;
const MESSAGE_FILTERED = Symbol.for("claude-mem-paseo-spawn-filter:message-filter");
const MESSAGE_ACCESSOR = Symbol.for("claude-mem-paseo-spawn-filter:message-accessor");
const HELLO_INTERVAL_MS = 15_000;
const VERDICT_TIMEOUT_MS = 2_500;
// Verdicts expire: if the gate is disabled/removed, cached "gated" verdicts
// must not suppress capture for the rest of a session's life. 60 s bounds
// the stale window; loopback revalidation per active session per minute is
// negligible.
const VERDICT_CACHE_TTL_MS = 60_000;
// Unknown answers (gate has no mapping yet) revalidate quickly so a
// mapping learned moments later takes effect instead of leaking a turn.
const UNKNOWN_VERDICT_TTL_MS = 5_000;
const FLUSH_DEADLINE_MS = 3_000;
// Suppressed-post buffer bounds (per agent key): detach-soon flows only
// ever hold a turn or two; these caps are just runaway protection.
const BUFFER_MAX_POSTS = 500;
const BUFFER_MAX_BYTES = 5_000_000;
const BUFFER_TTL_MS = 600_000;
const MAX_VERDICT_CACHE = 1000;
const PATCHED = Symbol.for("claude-mem-paseo-spawn-filter:fetch-patched");

function gateBase() {
  const fromEnv = typeof process !== "undefined" ? process?.env?.CLAUDE_MEM_PASEO_GATE_URL : undefined;
  const base = (typeof fromEnv === "string" && fromEnv.trim()) || DEFAULT_GATE_BASE;
  return base.replace(/\/+$/, "");
}

// The gate writes a per-host token (plugin data dir, 0600, same user) and
// requires it on /gate/* routes. Missing/unreadable token degrades to
// unauthenticated calls, which the gate rejects -> fail-open passthrough.
function readGateToken() {
  try {
    const home = process?.env?.PASEO_HOME || join(homedir(), ".paseo");
    const token = readFileSync(join(home, "plugin-data", PLUGIN_ID, "gate-token"), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

function gateHeaders() {
  const token = readGateToken();
  return token ? { "x-gate-token": token } : undefined;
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

const verdictCache = new Map(); // sessionID -> { gated, expiresAt, agentId }
const verdictInflight = new Map(); // sessionID -> Promise<verdict state>
// Suppressed capture posts buffered per agent (agentId from the gate
// verdict, falling back to sessionID): survives session-id changes across
// detach+reload, flushed when the verdict flips to known not-gated.
// key -> { posts: [{url, body}], bytes, expiresAt }
const suppressedBuffers = new Map();
const flushInflight = new Map(); // buffer key -> Promise<void> (serialize per agent)

export default {
  id: "claude-mem-paseo-spawn-filter",
  async setup(ctx) {
    const originalFetch = globalThis.fetch;
    if (typeof originalFetch !== "function") return async () => {};

    function cacheVerdict(sessionID, gated, agentId = null, known = true) {
      verdictCache.delete(sessionID);
      verdictCache.set(sessionID, {
        gated,
        known,
        expiresAt: Date.now() + (known ? VERDICT_CACHE_TTL_MS : UNKNOWN_VERDICT_TTL_MS),
        agentId,
      });
      while (verdictCache.size > MAX_VERDICT_CACHE) {
        const oldest = verdictCache.keys().next().value;
        if (oldest === undefined) break;
        verdictCache.delete(oldest);
      }
    }

    function bufferPost(key, url, body) {
      if (typeof body !== "string" || !body) return;
      const now = Date.now();
      let entry = suppressedBuffers.get(key);
      if (entry && (now > entry.expiresAt || entry.posts.length >= BUFFER_MAX_POSTS || entry.bytes + body.length > BUFFER_MAX_BYTES)) {
        // Bounded memory wins over completeness: drop the whole buffer
        // (and this post) rather than growing without limit.
        suppressedBuffers.delete(key);
        console.warn(`[claude-mem-spawn-filter] suppressed buffer overflow/drop for key ${key}`);
        return;
      }
      if (!entry) {
        entry = { posts: [], bytes: 0, expiresAt: now + BUFFER_TTL_MS };
        suppressedBuffers.set(key, entry);
      }
      entry.posts.push({ url, body });
      entry.bytes += body.length;
    }

    async function flushBuffer(key) {
      const pendingFlush = flushInflight.get(key);
      if (pendingFlush) return pendingFlush;
      const request = (async () => {
        const entry = suppressedBuffers.get(key);
        if (!entry || entry.posts.length === 0) return;
        const startedAt = Date.now();
        while (entry.posts.length > 0 && Date.now() - startedAt < FLUSH_DEADLINE_MS) {
          const post = entry.posts[0];
          try {
            const remaining = FLUSH_DEADLINE_MS - (Date.now() - startedAt);
            const response = await originalFetch(post.url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: post.body,
              signal: abortAfter(Math.max(250, Math.min(2_000, remaining))),
            });
            if (!response?.ok) break;
          } catch {
            break;
          }
          entry.posts.shift();
          entry.bytes -= post.body.length;
        }
        if (entry.posts.length === 0) suppressedBuffers.delete(key);
      })();
      flushInflight.set(key, request);
      try {
        await request;
      } finally {
        flushInflight.delete(key);
      }
    }

    async function fetchVerdict(sessionID) {
      const response = await originalFetch(
        `${gateBase()}/gate/verdict?sessionId=${encodeURIComponent(sessionID)}`,
        { headers: gateHeaders(), signal: abortAfter(VERDICT_TIMEOUT_MS) },
      );
      if (!response?.ok) throw new Error(`verdict http ${response?.status}`);
      const data = await response.json();
      return {
        gated: data?.gated === true,
        known: data?.known === true,
        agentId: typeof data?.agentId === "string" ? data.agentId : null,
      };
    }

    async function verdictState(sessionID, forceRefresh = false) {
      const unknown = { gated: false, known: false, agentId: null };
      if (typeof sessionID !== "string" || !sessionID) return unknown;
      // Join an in-flight refresh (e.g. from the prompt hook) instead of
      // answering from a stale cache entry: the pending result is fresher
      // and includes any buffer flush.
      const pending = verdictInflight.get(sessionID);
      if (pending) return pending;
      const cached = verdictCache.get(sessionID);
      if (cached && !forceRefresh) {
        if (cached.expiresAt > Date.now()) {
          return { gated: cached.gated, known: cached.known === true, agentId: cached.agentId ?? null };
        }
        verdictCache.delete(sessionID);
      }
      const request = (async () => {
        try {
          const { gated, known, agentId } = await fetchVerdict(sessionID);
          // A known flip to not-gated (detach) flushes buffered suppressed
          // posts for this agent BEFORE the caller proceeds, so the worker
          // row exists before this turn's own posts. Transport errors and
          // unknown answers never flush.
          if (known && !gated && agentId) await flushBuffer(agentId);
          // Unknown answers are cached only briefly (mapping may land
          // moments later); known answers use the full TTL. Transport
          // errors are NOT cached and evict any stale entry: a later post
          // retries once the gate is back, and disabling the gate
          // restores capture within one TTL window.
          cacheVerdict(sessionID, gated, agentId, known);
          return { gated, known, agentId };
        } catch {
          verdictCache.delete(sessionID);
          return unknown;
        } finally {
          verdictInflight.delete(sessionID);
        }
      })();
      verdictInflight.set(sessionID, request);
      return request;
    }

    async function verdictFor(sessionID, forceRefresh = false) {
      return (await verdictState(sessionID, forceRefresh)).gated;
    }

    function fakeOk() {
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    async function sessionIdAndBody(input, init) {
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
      if (!text) return { sessionID: null, text: null };
      try {
        const parsed = JSON.parse(text);
        return {
          sessionID: typeof parsed?.contentSessionId === "string" ? parsed.contentSessionId : null,
          text,
        };
      } catch {
        return { sessionID: null, text: null };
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
            const { sessionID, text } = await sessionIdAndBody(input, init);
            if (sessionID) {
              const state = await verdictState(sessionID);
              if (state.gated) {
                bufferPost(state.agentId ?? sessionID, rawUrl, text);
                return fakeOk();
              }
              // Not gated: verdictState already flushed any buffered
              // suppressed posts for this agent on a known flip.
            }
          }
        }
      } catch {
        // Never break the host's own fetch: fall through to the original.
      }
      return originalFetch(input, init);
    }

    // Refcounted single patch owner: a second setup without dispose of
    // the first (host-dependent) shares the first patch; only the last
    // cleanup restores the original fetch.
    let patchState = globalThis[PATCHED];
    if (patchState && typeof patchState === "object" && "patchedFetch" in patchState) {
      patchState.refs += 1;
    } else {
      patchState = { originalFetch, patchedFetch, refs: 1 };
      globalThis[PATCHED] = patchState;
      globalThis.fetch = patchedFetch;
    }

    // Heartbeat: tell the gate this server instance loaded the companion,
    // and when the server process started. The gate uses the live set of
    // heartbeats to decide whether the shared server is companion-covered.
    // One heartbeat owner per process: a second setup without dispose of
    // the first (host-dependent) must not spawn a duplicate timer with a
    // stale load time. The first setup's cleanup remains authoritative.
    const HEARTBEAT_STATE = Symbol.for("claude-mem-paseo-spawn-filter:heartbeat");
    let stopHeartbeat = () => {};
    if (!globalThis[HEARTBEAT_STATE]) {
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
          headers: { "content-type": "application/json", ...(gateHeaders() ?? {}) },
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
            discardEnv: (process?.env?.CLAUDE_MEM_WORKER_URL ?? "").startsWith(gateBase()),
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
      const heartbeatState = { timer: helloTimer, refs: 1 };
      globalThis[HEARTBEAT_STATE] = heartbeatState;
      stopHeartbeat = () => {
        heartbeatState.refs -= 1;
        if (heartbeatState.refs <= 0) {
          clearInterval(helloTimer);
          if (globalThis[HEARTBEAT_STATE] === heartbeatState) delete globalThis[HEARTBEAT_STATE];
        }
      };
    } else {
      const existingState = globalThis[HEARTBEAT_STATE];
      existingState.refs += 1;
      stopHeartbeat = () => {
        existingState.refs -= 1;
        if (existingState.refs <= 0) {
          clearInterval(existingState.timer);
          if (globalThis[HEARTBEAT_STATE] === existingState) delete globalThis[HEARTBEAT_STATE];
        }
      };
    }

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
      // cache hit rather than a loopback round-trip mid-post. Always
      // force-refresh here (and in the context hook): classification can
      // change between turns (detach + reload makes a gated session a
      // root), and the reload prompt must capture immediately, not after
      // cache expiry. Tool posts within the turn reuse this fresh verdict.
      await register(() =>
        sessionHook("prompt", async (event) => {
          if (event?.sessionID) void verdictFor(event.sessionID, true);
        }),
      );
      // Strip the memory-context block for gated sessions, whichever hook
      // order the host runs us in relative to the claude-mem plugin.
      // After-order: the tagged part is already pushed, remove it.
      // Before-order: wrap the shared system array so a later push of a
      // tagged part (by the claude-mem plugin's own context hook) is
      // swallowed. OpenCode's session-hook runner replaces event.messages
      // with a fresh mapped array after every context hook, which would
      // discard a proxy stored only as the property value; define an
      // accessor on the event so each replacement is sanitized and wrapped
      // again before claude-mem reads it. The message proxy sanitizes
      // existing blocks on read/assignment as well.
      const isMemoryPart = (part) =>
        part?.type === "text" &&
        typeof part.text === "string" &&
        part.text.startsWith(MEMORY_CONTEXT_OPEN);
      const stripMemoryBlocks = (text) => {
        if (typeof text !== "string" || !text.includes(MEMORY_CONTEXT_OPEN)) return text;
        return text.replace(MEMORY_CONTEXT_BLOCK_RE, "");
      };
      const sanitizeMessage = (message) => {
        if (!message || typeof message !== "object") return message;
        const content = message.content;
        if (typeof content === "string") {
          const stripped = stripMemoryBlocks(content);
          if (stripped !== content) message.content = stripped;
          return message;
        }
        if (!Array.isArray(content)) return message;
        for (let i = content.length - 1; i >= 0; i -= 1) {
          const part = content[i];
          if (isMemoryPart(part)) {
            content.splice(i, 1);
            continue;
          }
          if (
            part?.type === "text" &&
            typeof part.text === "string" &&
            part.text.includes(MEMORY_CONTEXT_OPEN)
          ) {
            const stripped = stripMemoryBlocks(part.text);
            if (stripped !== part.text) {
              if (stripped) part.text = stripped;
              else content.splice(i, 1);
            }
          }
        }
        return message;
      };
      const isIndexProp = (prop) => typeof prop === "string" && /^(?:0|[1-9]\d*)$/.test(prop);
      const installMessageFilter = (messages) => {
        if (messages[MESSAGE_FILTERED]) return messages;
        const proxy = new Proxy(messages, {
          get(target, prop, receiver) {
            if (prop === "push") {
              return (...items) =>
                Array.prototype.push.apply(
                  target,
                  items.map((message) => sanitizeMessage(message)),
                );
            }
            if (isIndexProp(prop)) {
              return sanitizeMessage(Reflect.get(target, prop, receiver));
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(proxy) : value;
          },
          set(target, prop, value) {
            if (isIndexProp(prop)) sanitizeMessage(value);
            return Reflect.set(target, prop, value);
          },
        });
        try {
          Object.defineProperty(proxy, MESSAGE_FILTERED, { value: true });
        } catch {
          // Non-extensible array: proxy still filters reads/writes.
        }
        return proxy;
      };
      const installMessagesAccessor = (event, initialMessages) => {
        const existing = Object.getOwnPropertyDescriptor(event, "messages");
        if (existing?.get?.[MESSAGE_ACCESSOR]) {
          if (Array.isArray(event.messages)) {
            for (const message of event.messages) sanitizeMessage(message);
          }
          return;
        }
        const sanitizeAll = (messages) => {
          if (!Array.isArray(messages)) return messages;
          for (const message of messages) sanitizeMessage(message);
          return installMessageFilter(messages);
        };
        let current = sanitizeAll(initialMessages);
        const get = () => current;
        const set = (next) => {
          current = sanitizeAll(next);
        };
        Object.defineProperty(get, MESSAGE_ACCESSOR, { value: true });
        try {
          Object.defineProperty(event, "messages", {
            configurable: true,
            enumerable: true,
            get,
            set,
          });
        } catch {
          // Non-configurable event: fall back to wrapping the value directly.
          try {
            event.messages = current;
          } catch {
            // Leave untouched; fail open.
          }
        }
      };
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
          if (!event?.sessionID) return;
          const hasSystem = Array.isArray(event.system);
          const hasMessages = Array.isArray(event.messages);
          if (!hasSystem && !hasMessages) return;
          if (!(await verdictFor(event.sessionID))) return;
          if (hasSystem) {
            for (let i = event.system.length - 1; i >= 0; i -= 1) {
              if (isMemoryPart(event.system[i])) event.system.splice(i, 1);
            }
            event.system = installPushFilter(event.system);
          }
          if (hasMessages) {
            installMessagesAccessor(event, event.messages);
          }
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
      stopHeartbeat();
      await Promise.allSettled(registrations.map((r) => r.dispose?.()));
      patchState.refs -= 1;
      if (patchState.refs <= 0) {
        if (globalThis.fetch === patchState.patchedFetch) {
          globalThis.fetch = patchState.originalFetch;
        }
        if (globalThis[PATCHED] === patchState) delete globalThis[PATCHED];
      }
    };
  },
};
