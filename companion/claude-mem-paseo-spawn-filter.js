// claude-mem-paseo-spawn-filter companion (OpenCode plugin).
//
// Loaded by every OpenCode server on the host (installed next to the
// claude-mem plugin). It does NOT decide anything itself: it asks the Paseo
// plugin's loopback verdict endpoint whether a session belongs to a Paseo
// agent spawned by another agent (or a background helper) and which claude-mem
// subagent skip settings are enabled. The Paseo plugin has no settings of its
// own; it follows claude-mem's settings.
//
// For sessions with gated=true:
// - skipObservations=true: make claude-mem's capture succeed silently
//   (fake 200 {}) and buffer the suppressed posts per agent.
// - skipContext=true: strip injected memory-context blocks from system
//   prompts and user messages.
// - skipObservations=false: capture passes through untouched.
// - skipContext=false: context injection passes through untouched.
// Memory tools are not disabled here; that matches claude-mem's skipContext
// behavior.
//
// Suppressed posts are buffered (bounded, per agent): if capture is allowed
// again (detach + reload, or skipObservations turned off), the buffer flushes
// to the worker in order, so the suppressed first turn is not lost. A buffer
// that never flushes expires silently.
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

const COMPANION_VERSION = 3;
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
const PATCHED = Symbol.for("claude-mem-paseo-spawn-filter:fetch-patched:v3");
const LEGACY_PATCHED = Symbol.for("claude-mem-paseo-spawn-filter:fetch-patched");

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

function companionDirectory(ctx) {
  const raw = ctx?.location?.directory ?? ctx?.directory;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function headerRecord(headers) {
  const out = {};
  if (!headers) return out;
  try {
    if (typeof headers.forEach === "function" && !Array.isArray(headers)) {
      headers.forEach((value, key) => {
        if (typeof value === "string") out[String(key).toLowerCase()] = value;
      });
      return out;
    }
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
          out[pair[0].toLowerCase()] = pair[1];
        }
      }
      return out;
    }
    if (typeof headers === "object") {
      for (const [key, value] of Object.entries(headers)) {
        if (typeof value === "string") out[key.toLowerCase()] = value;
      }
    }
  } catch {
    // Ignore malformed header collections; replay with the default headers.
  }
  return out;
}

// OpenCode can evaluate a plugin file once per hosted location while sharing
// one process and one global fetch patch. Keep verdict caches and suppressed
// buffers process-wide so hooks from one plugin instance and interception from
// the patched fetch see the same state.
const SHARED_STATE = Symbol.for("claude-mem-paseo-spawn-filter:state:v3");
function sharedState() {
  if (!globalThis[SHARED_STATE]) {
    globalThis[SHARED_STATE] = {
      // sessionID -> { gated, known, skipObservations, skipContext, expiresAt, agentId }
      verdictCache: new Map(),
      verdictInflight: new Map(), // sessionID -> Promise<verdict state>
      // Suppressed capture posts buffered per agent (agentId from the gate
      // verdict, falling back to sessionID): survives session-id changes across
      // detach+reload, flushed when capture is allowed again (not gated, or
      // skipObservations turned off).
      // key -> { posts: [{url, body, headers}], bytes, expiresAt }
      suppressedBuffers: new Map(),
      flushInflight: new Map(), // buffer key -> Promise<void> (serialize per agent)
    };
  }
  return globalThis[SHARED_STATE];
}
const shared = sharedState();
const verdictCache = shared.verdictCache;
const verdictInflight = shared.verdictInflight;
const suppressedBuffers = shared.suppressedBuffers;
const flushInflight = shared.flushInflight;

export default {
  id: "claude-mem-paseo-spawn-filter",
  async setup(ctx) {
    const currentPatch = globalThis[PATCHED];
    const legacyPatch = globalThis[LEGACY_PATCHED];
    const basePatch =
      currentPatch && typeof currentPatch === "object" && "originalFetch" in currentPatch
        ? currentPatch
        : legacyPatch && typeof legacyPatch === "object" && "originalFetch" in legacyPatch
          ? legacyPatch
          : null;
    const originalFetch = basePatch?.originalFetch ?? globalThis.fetch;
    if (typeof originalFetch !== "function") return async () => {};

    function cacheVerdict(sessionID, state) {
      const known = state.known === true;
      verdictCache.delete(sessionID);
      verdictCache.set(sessionID, {
        gated: state.gated === true,
        known,
        skipObservations: state.skipObservations === true,
        skipContext: state.skipContext === true,
        expiresAt: Date.now() + (known ? VERDICT_CACHE_TTL_MS : UNKNOWN_VERDICT_TTL_MS),
        agentId: typeof state.agentId === "string" ? state.agentId : null,
      });
      while (verdictCache.size > MAX_VERDICT_CACHE) {
        const oldest = verdictCache.keys().next().value;
        if (oldest === undefined) break;
        verdictCache.delete(oldest);
      }
    }

    function bufferPost(key, url, body, headers) {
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
      entry.posts.push({ url, body, headers: headers ?? {} });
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
            const headers = { ...(post.headers ?? {}) };
            if (!headers["content-type"]) headers["content-type"] = "application/json";
            const response = await originalFetch(post.url, {
              method: "POST",
              headers,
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
        skipObservations: data?.skipObservations === true,
        skipContext: data?.skipContext === true,
        agentId: typeof data?.agentId === "string" ? data.agentId : null,
      };
    }

    async function verdictState(sessionID, forceRefresh = false) {
      const unknown = {
        gated: false,
        known: false,
        skipObservations: false,
        skipContext: false,
        agentId: null,
      };
      if (typeof sessionID !== "string" || !sessionID) return unknown;
      // Join an in-flight refresh (e.g. from the prompt hook) instead of
      // answering from a stale cache entry: the pending result is fresher
      // and includes any buffer flush.
      const pending = verdictInflight.get(sessionID);
      if (pending) return pending;
      const cached = verdictCache.get(sessionID);
      if (cached && !forceRefresh) {
        if (cached.expiresAt > Date.now()) {
          return {
            gated: cached.gated,
            known: cached.known === true,
            skipObservations: cached.skipObservations === true,
            skipContext: cached.skipContext === true,
            agentId: cached.agentId ?? null,
          };
        }
        verdictCache.delete(sessionID);
      }
      const request = (async () => {
        try {
          const verdict = await fetchVerdict(sessionID);
          const { gated, known, agentId, skipObservations } = verdict;
          // A known verdict where capture is allowed again (detach, or
          // skipObservations turned off) flushes buffered suppressed posts for
          // this agent BEFORE the caller proceeds, so the worker row exists
          // before this turn's own posts. Transport errors and unknown
          // answers never flush.
          if (known && agentId && (!gated || !skipObservations)) await flushBuffer(agentId);
          // Unknown answers are cached only briefly (mapping may land
          // moments later); known answers use the full TTL. Transport
          // errors are NOT cached and evict any stale entry: a later post
          // retries once the gate is back, and disabling the gate
          // restores capture within one TTL window.
          cacheVerdict(sessionID, verdict);
          return verdict;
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
              if (state.gated && state.skipObservations) {
                const requestHeaders =
                  init?.headers ?? (input && typeof input === "object" ? input.headers : null);
                bufferPost(state.agentId ?? sessionID, rawUrl, text, headerRecord(requestHeaders));
                return fakeOk();
              }
              // Capture allowed (not gated, or skipObservations off):
              // verdictState already flushed any buffered suppressed posts.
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
    // cleanup restores the original fetch. A versioned symbol prevents a
    // pre-0.2.0 fetch patch from staying authoritative during hot reload;
    // when migrating, wrap the true original fetch and replace the legacy
    // patch in place.
    let patchState = globalThis[PATCHED];
    if (
      patchState &&
      typeof patchState === "object" &&
      "patchedFetch" in patchState &&
      globalThis.fetch === patchState.patchedFetch
    ) {
      patchState.refs += 1;
    } else {
      patchState = { originalFetch, patchedFetch, refs: 1 };
      globalThis[PATCHED] = patchState;
      globalThis.fetch = patchedFetch;
    }
    if (globalThis[LEGACY_PATCHED]) delete globalThis[LEGACY_PATCHED];

    // Heartbeat: tell the gate which locations in this process loaded the
    // companion and when each one loaded. One heartbeat owner per process is
    // shared by per-location plugin instances; per-directory reference counts
    // and load epochs mean each setup refreshes its directory's load time and
    // each cleanup removes only its own directory. The gate uses heartbeats to
    // decide whether the shared server is companion-covered for a location.
    const HEARTBEAT_STATE = Symbol.for("claude-mem-paseo-spawn-filter:heartbeat:v4");
    const setupDirectory = companionDirectory(ctx);
    const setupLoadEpochMs = Date.now();
    let stopHeartbeat = () => {};
    {
      let heartbeatState = globalThis[HEARTBEAT_STATE];
      if (!heartbeatState) {
        const instanceId = `${Date.now()}-${process?.pid ?? 0}-${Math.random().toString(36).slice(2)}`;
        const uptimeMs = Math.round((process?.uptime?.() ?? 0) * 1000);
        const serverStartEpochMs = Date.now() - uptimeMs;
        const state = {
          timer: null,
          refs: 0,
          directoryRefs: new Map(),
          directoryLoadEpochs: new Map(),
          latestLoadEpochMs: setupLoadEpochMs,
          sendHello: null,
        };
        state.sendHello = async () => {
          try {
            const directories = Array.from(state.directoryLoadEpochs.keys()).slice(0, 64);
            const directoryLoadEpochs = {};
            for (const directory of directories) {
              directoryLoadEpochs[directory] =
                state.directoryLoadEpochs.get(directory) ?? state.latestLoadEpochMs;
            }
            await originalFetch(`${gateBase()}/gate/hello`, {
              method: "POST",
              headers: { "content-type": "application/json", ...(gateHeaders() ?? {}) },
              body: JSON.stringify({
                instanceId,
                serverStartEpochMs,
                loadEpochMs: state.latestLoadEpochMs,
                paseoManaged: paseoManagedServer(),
                directories,
                directoryLoadEpochs,
                version: COMPANION_VERSION,
                pid: process?.pid ?? null,
              }),
              signal: abortAfter(2_000),
            });
          } catch {
            // Gate down: stay silent, fail open.
          }
        };
        const helloTimer = setInterval(() => void state.sendHello(), HELLO_INTERVAL_MS);
        helloTimer.unref?.();
        state.timer = helloTimer;
        globalThis[HEARTBEAT_STATE] = state;
        heartbeatState = state;
      }
      const existingState = heartbeatState;
      existingState.refs += 1;
      if (setupDirectory) {
        existingState.directoryRefs.set(
          setupDirectory,
          (existingState.directoryRefs.get(setupDirectory) ?? 0) + 1,
        );
        existingState.directoryLoadEpochs.set(setupDirectory, setupLoadEpochMs);
      }
      existingState.latestLoadEpochMs = Math.max(
        existingState.latestLoadEpochMs ?? 0,
        setupLoadEpochMs,
      );
      void existingState.sendHello?.();
      let stopped = false;
      stopHeartbeat = () => {
        if (stopped) return;
        stopped = true;
        if (setupDirectory) {
          const remaining = (existingState.directoryRefs.get(setupDirectory) ?? 0) - 1;
          if (remaining > 0) {
            existingState.directoryRefs.set(setupDirectory, remaining);
          } else {
            existingState.directoryRefs.delete(setupDirectory);
            existingState.directoryLoadEpochs.delete(setupDirectory);
          }
        }
        existingState.refs -= 1;
        if (existingState.refs <= 0) {
          clearInterval(existingState.timer);
          if (globalThis[HEARTBEAT_STATE] === existingState) delete globalThis[HEARTBEAT_STATE];
        }
        void existingState.sendHello?.();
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
          if (event?.sessionID) void verdictState(event.sessionID, true);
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
          const state = await verdictState(event.sessionID, true);
          if (!(state.gated && state.skipContext)) return;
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
