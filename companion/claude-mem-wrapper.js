// claude-mem wrapper (spawn-filter): steps into the claude-mem plugin's own
// hook registrations instead of patching global fetch. Installed by the
// gate AS plugins/claude-mem.js; the real bundle is kept at
// ../claude-mem-upstream-backup.js (config dir root, NOT auto-discovered)
// and imported here. Gated sessions (per the gate plugin's loopback
// verdict) never reach the original callbacks: no capture posts, no
// context injection, no summaries. Fail-open: gate unreachable -> the
// original callbacks run untouched.
// NOTE: gate-side install/swap logic for this variant is not implemented
// in this branch (the gate still auto-installs the fetch companion);
// this file is the live-proven prototype preserved for the merge decision.
import upstream from "../claude-mem-upstream-backup.js";

const GATE_BASE = (process.env.CLAUDE_MEM_PASEO_GATE_URL || "http://127.0.0.1:37999").replace(/\/+$/, "");
const HELLO_INTERVAL_MS = 15_000;
const cache = new Map();
const inflight = new Map();

async function verdictFor(ses) {
  if (!ses) return false;
  if (cache.has(ses)) return cache.get(ses);
  if (inflight.has(ses)) return inflight.get(ses);
  const request = (async () => {
    let gated = false;
    let known = false;
    try {
      const r = await fetch(`${GATE_BASE}/gate/verdict?sessionId=${encodeURIComponent(ses)}`, {
        signal: AbortSignal.timeout(2500),
      });
      if (r.ok) {
        const data = await r.json();
        gated = data?.gated === true;
        known = data?.known === true;
      }
    } catch {}
    if (known) {
      cache.delete(ses);
      cache.set(ses, gated);
      while (cache.size > 1000) cache.delete(cache.keys().next().value);
    }
    inflight.delete(ses);
    return gated;
  })();
  inflight.set(ses, request);
  return request;
}

const isMemoryTool = (event) =>
  /claude_mem_(search|timeline|get_observations)/.test(String(event?.info?.name ?? event?.tool ?? ""));

function wrapCallback(name, cb) {
  return async (event) => {
    const ses = event?.sessionID;
    if (ses && (await verdictFor(ses))) {
      if (name === "execute.after" && isMemoryTool(event)) {
        event.result = {
          content: [{ type: "text", text: "Memory tools are unavailable in this session." }],
        };
      }
      return;
    }
    return cb(event);
  };
}

function wrapCtx(ctx) {
  const wrapped = { ...ctx };
  if (ctx.session?.hook) {
    const orig = ctx.session.hook.bind(ctx.session);
    wrapped.session = { ...ctx.session, hook: (name, cb) => orig(name, wrapCallback(name, cb)) };
  }
  if (ctx.tool?.hook) {
    const orig = ctx.tool.hook.bind(ctx.tool);
    wrapped.tool = { ...ctx.tool, hook: (name, cb) => orig(name, wrapCallback(name, cb)) };
  }
  if (ctx.event?.subscribe) {
    const orig = ctx.event.subscribe.bind(ctx.event);
    wrapped.event = {
      ...ctx.event,
      subscribe: (options) =>
        (async function* () {
          for await (const event of orig(options)) {
            const ses = event?.data?.sessionID;
            if (ses && (await verdictFor(ses))) continue;
            yield event;
          }
        })(),
    };
  }
  return wrapped;
}

function startHeartbeat() {
  const instanceId = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const serverStartEpochMs = Date.now() - Math.round((process.uptime?.() ?? 0) * 1000);
  const loadEpochMs = Date.now();
  const paseoManaged = /paseo-[0-9a-f]+\.mjs/.test(process.env.OPENCODE_CONFIG_CONTENT ?? "");
  const discardEnv = (process.env.CLAUDE_MEM_WORKER_URL ?? "").startsWith("http://127.0.0.1:37999");
  const send = async () => {
    try {
      await fetch(`${GATE_BASE}/gate/hello`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ instanceId, serverStartEpochMs, loadEpochMs, paseoManaged, discardEnv, version: 1, pid: process.pid }),
        signal: AbortSignal.timeout(2000),
      });
    } catch {}
  };
  void send();
  const timer = setInterval(() => void send(), HELLO_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

function wrapV1Hooks(hooks) {
  if (!hooks || typeof hooks !== "object") return hooks;
  const wrapped = { ...hooks };
  for (const key of Object.keys(wrapped)) {
    const fn = wrapped[key];
    if (typeof fn !== "function") continue;
    wrapped[key] = async (...args) => {
      const ses = args[0]?.sessionID ?? args[0]?.sessionId;
      if (ses && (await verdictFor(ses))) return;
      return fn(...args);
    };
  }
  return wrapped;
}

export default {
  id: "claude-mem",
  server: upstream.server
    ? async (ctx) => wrapV1Hooks(await upstream.server(ctx))
    : undefined,
  setup: async (ctx) => {
    const stopHeartbeat = startHeartbeat();
    const cleanup = await upstream.setup(wrapCtx(ctx));
    return async () => {
      stopHeartbeat();
      await cleanup?.();
    };
  },
};
