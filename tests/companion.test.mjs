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
const ENV_KEYS = ["PASEO_HOME", "CLAUDE_MEM_PASEO_GATE_URL", "OPENCODE_CONFIG_CONTENT"];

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
  let flipGated2 = false;
  const flagsBySession = new Map([
    ["ses_gated", { skipObservations: true, skipContext: true }],
    ["ses_gated2", { skipObservations: true, skipContext: true }],
    ["ses_flags_obs_only", { skipObservations: true, skipContext: false }],
    ["ses_flags_ctx_only", { skipObservations: false, skipContext: true }],
    ["ses_flags_off", { skipObservations: false, skipContext: false }],
    ["ses_flags_live", { skipObservations: true, skipContext: true }],
  ]);
  const agentIdsBySession = new Map([
    ["ses_gated", "agent-1"],
    ["ses_gated2", "agent-1"],
    ["ses_root", "agent-2"],
    ["ses_flags_obs_only", "agent-flags-obs"],
    ["ses_flags_ctx_only", "agent-flags-ctx"],
    ["ses_flags_off", "agent-flags-off"],
    ["ses_flags_live", "agent-flags-live"],
  ]);

  // Models OpenCode's post-context-hook `messages = messages.map(qCH)`
  // normalization, which builds a fresh array with cloned messages/parts.
  const normalizeHostMessages = (event) => {
    event.messages = event.messages.map((message) => ({
      ...message,
      content: Array.isArray(message.content)
        ? message.content.map((part) => ({ ...part }))
        : message.content,
    }));
  };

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
        const flags = flagsBySession.get(ses);
        const flagGated =
          ses !== "ses_gated" && ses !== "ses_gated2" && Boolean(flags);
        const gated =
          ses === "ses_gated" ||
          (!flipGated2 && ses === "ses_gated2") ||
          flagGated;
        const known = ses !== "ses_unknown";
        const agentId = agentIdsBySession.get(ses) ?? null;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            gated,
            known,
            agentId,
            skipObservations: gated ? flags?.skipObservations === true : false,
            skipContext: gated ? flags?.skipContext === true : false,
          }),
        );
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
      location: { directory: "/tmp/companion-test-workspace" },
      session: {
        hook: async (name, cb) => {
          hooks[name] = cb;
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

  test("registers session hooks only", () => {
    assert.equal(typeof hooks.context, "function", "context hook registered");
    assert.equal(typeof hooks.prompt, "function", "prompt hook registered");
    assert.deepEqual(Object.keys(hooks).sort(), ["context", "prompt"]);
    console.log("PASS hooks registered");
  });

  test("sends hello heartbeat on setup", async () => {
    await waitFor(() => hellos.length >= 1, "hello sent");
    assert.equal(typeof hellos[0].instanceId, "string");
    assert.equal(typeof hellos[0].serverStartEpochMs, "number");
    assert.equal(typeof hellos[0].loadEpochMs, "number");
    assert.equal(hellos[0].paseoManaged, false);
    assert.deepEqual(hellos[0].directories, ["/tmp/companion-test-workspace"]);
    assert.equal("discardEnv" in hellos[0], false);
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

  test("follows skipObservations independently of skipContext", async () => {
    // gated + skipObservations=true + skipContext=false: capture is dropped,
    // memory context and tool behavior remain untouched.
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/sessions/observations", {
      method: "POST",
      body: JSON.stringify({ contentSessionId: "ses_flags_obs_only", tool_name: "bash" }),
    });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before, "obs-only: capture must not reach worker");

    const system = [
      { type: "text", text: "base prompt" },
      { type: "text", text: "<claude-mem-context>\nKEEP MEMORY\n</claude-mem-context>" },
    ];
    const event = {
      sessionID: "ses_flags_obs_only",
      system,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "question" },
            { type: "text", text: "<claude-mem-context>\nKEEP RECALL\n</claude-mem-context>" },
          ],
        },
      ],
    };
    await hooks.context(event);
    assert.equal(system.length, 2, "obs-only: system context kept");
    assert.match(system[1].text, /KEEP MEMORY/);
    assert.equal(event.messages[0].content.length, 2, "obs-only: message context kept");
    assert.match(event.messages[0].content[1].text, /KEEP RECALL/);
    console.log("PASS flags obs-only");
  });

  test("follows skipContext independently of skipObservations", async () => {
    // gated + skipObservations=false + skipContext=true: capture passes,
    // injected memory context is stripped.
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/sessions/observations", {
      method: "POST",
      body: JSON.stringify({ contentSessionId: "ses_flags_ctx_only", tool_name: "bash" }),
    });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before + 1, "ctx-only: capture passes through");

    const system = [
      { type: "text", text: "base prompt" },
      { type: "text", text: "<claude-mem-context>\nSTRIP MEMORY\n</claude-mem-context>" },
    ];
    const event = {
      sessionID: "ses_flags_ctx_only",
      system,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "question" },
            { type: "text", text: "<claude-mem-context>\nSTRIP RECALL\n</claude-mem-context>" },
          ],
        },
      ],
    };
    await hooks.context(event);
    assert.equal(system.length, 1, "ctx-only: system context stripped");
    assert.equal(system[0].text, "base prompt");
    assert.equal(event.messages[0].content.length, 1, "ctx-only: message context stripped");
    assert.equal(event.messages[0].content[0].text, "question");
    console.log("PASS flags ctx-only");
  });

  test("does nothing when claude-mem skip flags are both false", async () => {
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/sessions/observations", {
      method: "POST",
      body: JSON.stringify({ contentSessionId: "ses_flags_off", tool_name: "bash" }),
    });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before + 1, "flags-off: capture passes through");

    const system = [
      { type: "text", text: "base prompt" },
      { type: "text", text: "<claude-mem-context>\nKEEP MEMORY\n</claude-mem-context>" },
    ];
    const event = {
      sessionID: "ses_flags_off",
      system,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "question" },
            { type: "text", text: "<claude-mem-context>\nKEEP RECALL\n</claude-mem-context>" },
          ],
        },
      ],
    };
    await hooks.context(event);
    assert.equal(system.length, 2, "flags-off: system context kept");
    assert.equal(event.messages[0].content.length, 2, "flags-off: message context kept");
    console.log("PASS flags off");
  });

  test("prompt revalidation follows changed claude-mem flags and flushes buffered capture", async () => {
    const before = workerCalls.length;
    const res = await fetch("https://mem.example/api/sessions/observations", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-claude-mem-token": "local-secret",
      },
      body: JSON.stringify({ contentSessionId: "ses_flags_live", tool_name: "bash" }),
    });
    assert.equal(res.status, 200);
    assert.equal(workerCalls.length, before, "initial skipObservations=true buffers capture");

    flagsBySession.set("ses_flags_live", { skipObservations: false, skipContext: false });
    const queriesBefore = verdictQueries.filter((s) => s === "ses_flags_live").length;
    await hooks.prompt({ sessionID: "ses_flags_live" });
    await waitFor(
      () => verdictQueries.filter((s) => s === "ses_flags_live").length === queriesBefore + 1,
      "live prompt verdict revalidated",
    );
    await waitFor(() => workerCalls.length >= before + 1, "buffered capture flushed when skipObservations turns off");
    assert.equal(workerCalls.length, before + 1, "buffered capture flushed once");
    assert.match(workerCalls[before].init.body, /ses_flags_live/);
    assert.equal(
      workerCalls[before].init.headers["x-claude-mem-token"],
      "local-secret",
      "buffered capture replays original worker auth headers",
    );
    assert.equal(workerCalls[before].init.headers["content-type"], "application/json");

    const resAfter = await fetch("https://mem.example/api/sessions/observations", {
      method: "POST",
      body: JSON.stringify({ contentSessionId: "ses_flags_live", tool_name: "read" }),
    });
    assert.equal(resAfter.status, 200);
    assert.equal(workerCalls.length, before + 2, "capture passes after skipObservations turns off");
    console.log("PASS flags live revalidation");
  });

  test("context hook force-refreshes verdict for runtime setting changes", async () => {
    flagsBySession.set("ses_flags_ctx_only", { skipObservations: false, skipContext: false });
    const system = [
      { type: "text", text: "base prompt" },
      { type: "text", text: "<claude-mem-context>\nKEEP AFTER FLIP\n</claude-mem-context>" },
    ];
    await hooks.context({ sessionID: "ses_flags_ctx_only", system });
    assert.equal(system.length, 2, "context hook picks up skipContext=false without waiting for TTL");
    console.log("PASS context hook force refresh");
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

  test("strips memory context from message content arrays for gated sessions only", async () => {
    const gatedEvent = {
      sessionID: "ses_gated",
      system: [{ type: "text", text: "base prompt" }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "user question" },
            { type: "image", url: "keep-me" },
            { type: "text", text: "<claude-mem-context>\nSEMANTIC RECALL\n</claude-mem-context>" },
          ],
        },
      ],
    };
    await hooks.context(gatedEvent);
    assert.equal(gatedEvent.messages[0].content.length, 2, "memory part stripped for gated");
    assert.equal(gatedEvent.messages[0].content[0].text, "user question");
    assert.equal(gatedEvent.messages[0].content[1].url, "keep-me");
    const rootEvent = {
      sessionID: "ses_root",
      system: [{ type: "text", text: "base prompt" }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "user question" },
            { type: "image", url: "keep-me" },
            { type: "text", text: "<claude-mem-context>\nSEMANTIC RECALL\n</claude-mem-context>" },
          ],
        },
      ],
    };
    await hooks.context(rootEvent);
    assert.equal(rootEvent.messages[0].content.length, 3, "root message content untouched");
    console.log("PASS context message array strip gated-only");
  });

  test("strips memory context blocks from string message content for gated sessions only", async () => {
    const gatedEvent = {
      sessionID: "ses_gated",
      system: [{ type: "text", text: "base prompt" }],
      messages: [
        {
          role: "user",
          content: "USER TEXT\n\n<claude-mem-context>\nSEMANTIC RECALL\n</claude-mem-context>",
        },
        { role: "assistant", content: "assistant reply" },
      ],
    };
    await hooks.context(gatedEvent);
    assert.equal(gatedEvent.messages[0].content, "USER TEXT", "memory block stripped, user text kept");
    assert.equal(gatedEvent.messages[1].content, "assistant reply", "other message untouched");
    const rootEvent = {
      sessionID: "ses_root",
      system: [{ type: "text", text: "base prompt" }],
      messages: [
        {
          role: "user",
          content: "USER TEXT\n\n<claude-mem-context>\nSEMANTIC RECALL\n</claude-mem-context>",
        },
      ],
    };
    await hooks.context(rootEvent);
    assert.match(rootEvent.messages[0].content, /<claude-mem-context>/, "root message untouched");
    console.log("PASS context string message strip gated-only");
  });

  test("message filter sanitizes memory parts assigned after context hook", async () => {
    const gatedEvent = {
      sessionID: "ses_gated",
      system: [{ type: "text", text: "base prompt" }],
      messages: [{ role: "user", content: [{ type: "text", text: "user question" }] }],
    };
    await hooks.context(gatedEvent);
    const updatedMessage = {
      ...gatedEvent.messages[0],
      content: [
        ...gatedEvent.messages[0].content,
        { type: "text", text: "<claude-mem-context>\nLATE SEMANTIC RECALL\n</claude-mem-context>" },
      ],
    };
    gatedEvent.messages[0] = updatedMessage;
    const storedGated = gatedEvent.messages[0];
    assert.equal(storedGated.content.length, 1, "late memory part sanitized for gated");
    assert.equal(storedGated.content[0].text, "user question");
    assert.doesNotMatch(JSON.stringify(gatedEvent.messages), /claude-mem-context/);

    const rootEvent = {
      sessionID: "ses_root",
      system: [{ type: "text", text: "base prompt" }],
      messages: [{ role: "user", content: [{ type: "text", text: "user question" }] }],
    };
    await hooks.context(rootEvent);
    const rootUpdatedMessage = {
      ...rootEvent.messages[0],
      content: [
        ...rootEvent.messages[0].content,
        { type: "text", text: "<claude-mem-context>\nROOT RECALL\n</claude-mem-context>" },
      ],
    };
    rootEvent.messages[0] = rootUpdatedMessage;
    assert.equal(rootEvent.messages[0].content.length, 2, "root keeps injected content");
    assert.match(JSON.stringify(rootEvent.messages), /ROOT RECALL/);
    console.log("PASS message filter (before-order)");
  });

  test("message filter survives host map replacement and late array injection", async () => {
    const gatedEvent = {
      sessionID: "ses_gated",
      system: [{ type: "text", text: "base prompt" }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "user question" },
            { type: "image", url: "keep-me" },
          ],
        },
      ],
    };
    await hooks.context(gatedEvent);
    normalizeHostMessages(gatedEvent);
    const gatedMessages = gatedEvent.messages;
    const gatedIndex = gatedMessages.length - 1;
    gatedMessages[gatedIndex] = {
      ...gatedMessages[gatedIndex],
      content: [
        ...gatedMessages[gatedIndex].content,
        { type: "text", text: "<claude-mem-context>\nHOST REPLACEMENT RECALL\n</claude-mem-context>" },
      ],
    };
    normalizeHostMessages(gatedEvent);
    const storedGated = gatedEvent.messages[0];
    assert.equal(storedGated.content.length, 2, "memory part stripped after host replacement");
    assert.equal(storedGated.content[0].text, "user question");
    assert.equal(storedGated.content[1].url, "keep-me");
    assert.doesNotMatch(JSON.stringify(gatedEvent.messages), /claude-mem-context/);

    const rootEvent = {
      sessionID: "ses_root",
      system: [{ type: "text", text: "base prompt" }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "user question" },
            { type: "image", url: "keep-me" },
          ],
        },
      ],
    };
    await hooks.context(rootEvent);
    normalizeHostMessages(rootEvent);
    const rootMessages = rootEvent.messages;
    const rootIndex = rootMessages.length - 1;
    rootMessages[rootIndex] = {
      ...rootMessages[rootIndex],
      content: [
        ...rootMessages[rootIndex].content,
        { type: "text", text: "<claude-mem-context>\nROOT RECALL\n</claude-mem-context>" },
      ],
    };
    normalizeHostMessages(rootEvent);
    assert.equal(rootEvent.messages[0].content.length, 3, "root keeps injected content after host replacement");
    assert.match(JSON.stringify(rootEvent.messages), /ROOT RECALL/);
    console.log("PASS host replacement array injection filtered gated-only");
  });

  test("message filter survives host map replacement and late string injection", async () => {
    const gatedEvent = {
      sessionID: "ses_gated",
      system: [{ type: "text", text: "base prompt" }],
      messages: [{ role: "user", content: "  USER TEXT  \n" }],
    };
    await hooks.context(gatedEvent);
    normalizeHostMessages(gatedEvent);
    const gatedMessages = gatedEvent.messages;
    gatedMessages[0] = {
      ...gatedMessages[0],
      content: `${gatedMessages[0].content}\n\n<claude-mem-context>\nSTRING HOST RECALL\n</claude-mem-context>`,
    };
    normalizeHostMessages(gatedEvent);
    assert.equal(
      gatedEvent.messages[0].content,
      "  USER TEXT  \n",
      "string block + separator stripped, user whitespace preserved",
    );
    assert.doesNotMatch(JSON.stringify(gatedEvent.messages), /claude-mem-context/);

    const rootEvent = {
      sessionID: "ses_root",
      system: [{ type: "text", text: "base prompt" }],
      messages: [{ role: "user", content: "  USER TEXT  \n" }],
    };
    await hooks.context(rootEvent);
    normalizeHostMessages(rootEvent);
    const rootMessages = rootEvent.messages;
    rootMessages[0] = {
      ...rootMessages[0],
      content: `${rootMessages[0].content}\n\n<claude-mem-context>\nROOT RECALL\n</claude-mem-context>`,
    };
    normalizeHostMessages(rootEvent);
    assert.match(rootEvent.messages[0].content, /ROOT RECALL/, "root keeps injected string block");
    assert.ok(rootEvent.messages[0].content.startsWith("  USER TEXT  \n"));
    console.log("PASS host replacement string injection filtered gated-only");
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
