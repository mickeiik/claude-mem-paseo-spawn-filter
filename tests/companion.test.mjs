import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createServer } from "node:http";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMPANION_SOURCE = join(REPO_ROOT, "companion", "claude-mem-paseo-spawn-filter.js");
const TEST_TOKEN = "A".repeat(43);
const ENV_KEYS = [
  "PASEO_HOME",
  "CLAUDE_MEM_PASEO_GATE_URL",
  "OPENCODE_CONFIG_CONTENT",
  "CLAUDE_MEM_WORKER_URL",
];

async function waitFor(predicate, message, timeoutMs = 3_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  if (!predicate()) throw new Error(`Timed out waiting for: ${message}`);
}

describe("companion", { concurrency: false }, () => {
  let tempDir;
  let paseoHome;
  let tokenPath;
  let gate;
  let gateBase;
  let companion;
  let companionCleanup;
  let realFetch;
  let envSnapshot;
  const workerCalls = [];
  const verdictQueries = [];
  const hellos = [];
  const hooks = {};
  const toolHooks = {};
  let flipGated2 = false;

  async function closeGate() {
    if (!gate || !gate.listening) return;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        gate.closeAllConnections?.();
        done();
      }, 1_000);
      timer.unref?.();
      gate.close(() => {
        clearTimeout(timer);
        done();
      });
      gate.closeIdleConnections?.();
    });
  }

  before(async () => {
    envSnapshot = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

    tempDir = mkdtempSync(join(tmpdir(), "claude-mem-paseo-spawn-filter-test-"));
    paseoHome = join(tempDir, "paseo-home");
    tokenPath = join(paseoHome, "plugin-data", "claude-mem-paseo-spawn-filter", "gate-token");
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, TEST_TOKEN);

    delete process.env.OPENCODE_CONFIG_CONTENT;
    delete process.env.CLAUDE_MEM_WORKER_URL;
    process.env.PASEO_HOME = paseoHome;

    gate = createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.headers["x-gate-token"] !== TEST_TOKEN) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (url.pathname === "/gate/verdict") {
        const ses = url.searchParams.get("sessionId");
        verdictQueries.push(ses);
        const gated = ses === "ses_gated" || (!flipGated2 && ses === "ses_gated2");
        const known = ses !== "ses_unknown";
        const agentId =
          ses === "ses_gated" || ses === "ses_gated2"
            ? "agent-1"
            : ses === "ses_root"
              ? "agent-2"
              : null;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ gated, known, agentId }));
        return;
      }
      if (url.pathname === "/gate/hello") {
        let body = "";
        for await (const chunk of req) body += chunk;
        hellos.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
    await new Promise((resolve, reject) => {
      gate.once("error", reject);
      gate.listen(0, "127.0.0.1", resolve);
    });
    const address = gate.address();
    assert.ok(address && typeof address === "object", "gate bound to loopback");
    gateBase = `http://127.0.0.1:${address.port}`;
    process.env.CLAUDE_MEM_PASEO_GATE_URL = gateBase;

    realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith(gateBase)) return realFetch(url, init);
      workerCalls.push({ url: u, init });
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const companionCopy = join(tempDir, "companion.mjs");
    copyFileSync(COMPANION_SOURCE, companionCopy);
    companion = (await import(pathToFileURL(companionCopy).href)).default;

    const fakeCtx = {
      session: {
        hook: async (name, cb) => {
          hooks[name] = cb;
          return { dispose() {} };
        },
      },
      tool: {
        hook: async (name, cb) => {
          toolHooks[name] = cb;
          return { dispose() {} };
        },
      },
    };
    companionCleanup = await companion.setup(fakeCtx);
  });

  after(async () => {
    try {
      if (typeof companionCleanup === "function") await companionCleanup();
    } finally {
      if (realFetch) globalThis.fetch = realFetch;
      if (envSnapshot) {
        for (const [key, value] of envSnapshot) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      try {
        await closeGate();
      } catch {
        // Best effort during teardown.
      }
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("registers hooks", () => {
    assert.equal(typeof hooks.context, "function", "context hook registered");
    assert.equal(typeof hooks.prompt, "function", "prompt hook registered");
    assert.equal(typeof toolHooks["execute.after"], "function", "tool hook registered");
    console.log("PASS hooks registered");
  });

  test("sends hello heartbeat on setup", async () => {
    await waitFor(() => hellos.length >= 1, "hello sent");
    assert.equal(typeof hellos[0].instanceId, "string");
    assert.equal(typeof hellos[0].serverStartEpochMs, "number");
    assert.equal(typeof hellos[0].loadEpochMs, "number");
    assert.equal(hellos[0].paseoManaged, false);
    assert.equal(hellos[0].discardEnv, false);
    console.log("PASS hello heartbeat", JSON.stringify(hellos[0]));
  });

  test("drops gated init without reaching worker", async () => {
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/sessions/init", {
      method: "POST",
      body: JSON.stringify({ contentSessionId: "ses_gated", prompt: "hi" }),
    });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before, "gated init must not reach worker");
    console.log("PASS gated init dropped");
  });

  test("drops gated observation and caches verdict", async () => {
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/sessions/observations", {
      method: "POST",
      body: JSON.stringify({ contentSessionId: "ses_gated", tool_name: "bash" }),
    });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before, "gated observation must not reach worker");
    const gatedQueries = verdictQueries.filter((s) => s === "ses_gated").length;
    assert.equal(gatedQueries, 1, `verdict cached (queries=${gatedQueries})`);
    console.log("PASS gated observation dropped + verdict cached");
  });

  test("passes root observation through", async () => {
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/sessions/observations", {
      method: "POST",
      body: JSON.stringify({ contentSessionId: "ses_root", tool_name: "bash" }),
    });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before + 1, "root observation passes through");
    console.log("PASS root passthrough");
  });

  test("passes unknown session observation through", async () => {
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/sessions/observations", {
      method: "POST",
      body: JSON.stringify({ contentSessionId: "ses_unknown", tool_name: "bash" }),
    });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before + 1, "unknown passes through");
    console.log("PASS unknown passthrough");
  });

  test("passes non-capture paths through even for gated sessions", async () => {
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/context/inject?cwd=/x", { method: "GET" });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before + 1, "inject GET itself passes (strip is hook-level)");
    console.log("PASS non-capture path passthrough");
  });

  test("strips memory context for gated sessions only", async () => {
    const gatedSystem = [
      { type: "text", text: "base prompt" },
      { type: "text", text: "<claude-mem-context>\nSECRET MEMORY\n</claude-mem-context>" },
    ];
    await hooks.context({ sessionID: "ses_gated", system: gatedSystem });
    assert.equal(gatedSystem.length, 1, "memory part stripped for gated");
    assert.equal(gatedSystem[0].text, "base prompt");
    const rootSystem = [
      { type: "text", text: "base prompt" },
      { type: "text", text: "<claude-mem-context>\nMEMORY\n</claude-mem-context>" },
    ];
    await hooks.context({ sessionID: "ses_root", system: rootSystem });
    assert.equal(rootSystem.length, 2, "root context untouched");
    console.log("PASS context strip gated-only");
  });

  test("prompt hook primes verdict cache", async () => {
    await hooks.prompt({ sessionID: "ses_gated2" });
    await waitFor(
      () => verdictQueries.filter((s) => s === "ses_gated2").length === 1,
      "prompt verdict query",
    );
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/sessions/observations", {
      method: "POST",
      body: JSON.stringify({ contentSessionId: "ses_gated2", tool_name: "read" }),
    });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before, "primed gated observation dropped");
    assert.equal(
      verdictQueries.filter((s) => s === "ses_gated2").length,
      1,
      "no second query after prime",
    );
    console.log("PASS prompt priming");
  });

  test("prompt revalidation picks up verdict flip and flushes buffered posts in order", async () => {
    flipGated2 = true;
    try {
      const beforeFlip = workerCalls.length;
      await hooks.prompt({ sessionID: "ses_gated2" });
      await waitFor(
        () => verdictQueries.filter((s) => s === "ses_gated2").length === 2,
        "prompt hook revalidated",
      );
      await waitFor(
        () => workerCalls.length >= beforeFlip + 3,
        "buffered posts flushed on flip",
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Buffered suppressed posts for agent-1 flush in order on the known flip:
      // ses_gated init + ses_gated observation + ses_gated2 observation.
      assert.equal(workerCalls.length, beforeFlip + 3, "buffered posts flushed on flip");
      assert.match(workerCalls[beforeFlip].url, /\/api\/sessions\/init/);
      assert.match(workerCalls[beforeFlip].init.body, /ses_gated/);
      console.log("PASS buffered posts flushed on known flip");

      const before = workerCalls.length;
      const res = await fetch("https://mem.example/api/sessions/observations", {
        method: "POST",
        body: JSON.stringify({ contentSessionId: "ses_gated2", tool_name: "read" }),
      });
      assert.equal(res.status, 200);
      assert.equal(
        workerCalls.length,
        before + 1,
        "post-detach observation passes through immediately",
      );
      console.log("PASS prompt revalidation picks up verdict flip immediately");
    } finally {
      flipGated2 = false;
    }
  });

  test("push-filter swallows memory parts pushed after context hook", async () => {
    const fwdEvent = {
      sessionID: "ses_gated",
      system: [{ type: "text", text: "base prompt" }],
    };
    await hooks.context(fwdEvent);
    fwdEvent.system.push({
      type: "text",
      text: "<claude-mem-context>\nLEAK\n</claude-mem-context>",
    });
    fwdEvent.system.push({ type: "text", text: "kept" });
    assert.equal(fwdEvent.system.length, 2, "push filter swallows later memory part");
    assert.equal(fwdEvent.system[1].text, "kept");
    console.log("PASS push-filter (before-order)");
  });

  test("informational: no-session inject fetch behavior", async () => {
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/context/inject?cwd=/x", { method: "GET" });
    assert.equal(res.status, 200);
    console.log(`INFO ALS inject dropped=${workerCalls.length === before}`);
  });

  test("blanks claude_mem tool results for gated sessions", async () => {
    const toolEvent = {
      sessionID: "ses_gated",
      tool: "claude_mem_search",
      info: { name: "claude_mem_search" },
      result: { content: [{ type: "text", text: "MEMORY RESULTS" }] },
    };
    await toolHooks["execute.after"](toolEvent);
    assert.match(toolEvent.result.content[0].text, /unavailable/);
    console.log("PASS tool result blanked for gated");
  });

  test("missing token fails open", async () => {
    renameSync(tokenPath, `${tokenPath}.bak`);
    try {
      const before = workerCalls.length;
      const res = await fetch("https://mem.example/api/sessions/observations", {
        method: "POST",
        body: JSON.stringify({ contentSessionId: "ses_notoken", tool_name: "bash" }),
      });
      assert.equal(res.status, 200);
      assert.equal(workerCalls.length, before + 1, "missing token: verdict rejected, passthrough");
      console.log("PASS missing token fail-open");
    } finally {
      renameSync(`${tokenPath}.bak`, tokenPath);
    }
  });

  test("verdict TTL expiry evicts stale gated verdict and fails open", async () => {
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      fakeNow += 61_000;
      await closeGate();
      const before = workerCalls.length;
      const res = await fetch("https://mem.example/api/sessions/observations", {
        method: "POST",
        body: JSON.stringify({ contentSessionId: "ses_gated", tool_name: "bash" }),
      });
      assert.equal(res.status, 200);
      assert.equal(
        workerCalls.length,
        before + 1,
        "expired gated verdict + gate down: passthrough",
      );
      console.log("PASS verdict TTL expiry evicts stale gated");
    } finally {
      Date.now = realNow;
    }
  });

  test("gate-down fail-open for new sessions", async () => {
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/sessions/observations", {
      method: "POST",
      body: JSON.stringify({ contentSessionId: "ses_new_after_gate_down", tool_name: "bash" }),
    });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before + 1, "gate down: fail-open passthrough");
    console.log("PASS gate-down fail-open");
  });
});
