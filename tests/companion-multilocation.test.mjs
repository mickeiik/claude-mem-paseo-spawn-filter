import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createServer } from "node:http";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMPANION_SOURCE = join(REPO_ROOT, "companion", "claude-mem-paseo-spawn-filter.js");
const TEST_TOKEN = "B".repeat(43);
const ENV_KEYS = ["PASEO_HOME", "CLAUDE_MEM_PASEO_GATE_URL", "OPENCODE_CONFIG_CONTENT"];

async function waitFor(predicate, message, timeoutMs = 3_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  if (!predicate()) throw new Error(`Timed out waiting for: ${message}`);
}

describe("companion multi-location lifecycle", { concurrency: false }, () => {
  let tempDir;
  let paseoHome;
  let gate;
  let gateBase;
  let realFetch;
  let envSnapshot;
  let companion;
  const hellos = [];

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
    tempDir = mkdtempSync(join(tmpdir(), "claude-mem-paseo-spawn-filter-multi-"));
    paseoHome = join(tempDir, "paseo-home");
    const tokenPath = join(paseoHome, "plugin-data", "claude-mem-paseo-spawn-filter", "gate-token");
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
    const companionCopy = join(tempDir, "companion.mjs");
    copyFileSync(COMPANION_SOURCE, companionCopy);
    companion = (await import(pathToFileURL(companionCopy).href)).default;
  });

  after(async () => {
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
  });

  test("tracks per-directory refs and load epochs across shared setups and disposals", async () => {
    const dirA = "/tmp/companion-multi-a";
    const dirB = "/tmp/companion-multi-b";
    const cleanupA1 = await companion.setup({ location: { directory: dirA } });
    await waitFor(
      () => hellos.some((h) => h.directories?.length === 1 && h.directories[0] === dirA),
      "hello for A1",
    );
    const firstA = hellos.find((h) => h.directories?.[0] === dirA);
    assert.equal(typeof firstA.directoryLoadEpochs?.[dirA], "number");

    await new Promise((resolve) => setTimeout(resolve, 20));
    const cleanupB = await companion.setup({ location: { directory: dirB } });
    await waitFor(
      () => hellos.some((h) => h.directories?.length === 2 && h.directories.includes(dirB)),
      "hello for A+B",
    );
    const helloAB = [...hellos]
      .reverse()
      .find((h) => h.directories?.length === 2 && h.directories.includes(dirB));
    assert.ok(helloAB.directoryLoadEpochs[dirA] <= helloAB.directoryLoadEpochs[dirB]);
    assert.ok(helloAB.loadEpochMs >= helloAB.directoryLoadEpochs[dirB]);

    await new Promise((resolve) => setTimeout(resolve, 20));
    const beforeA2 = Date.now();
    const cleanupA2 = await companion.setup({ location: { directory: dirA } });
    await waitFor(
      () =>
        hellos.some(
          (h) =>
            h.directories?.length === 2 &&
            h.directoryLoadEpochs?.[dirA] >= beforeA2 &&
            h.loadEpochMs >= beforeA2,
        ),
      "hello for A reload while B alive",
    );

    const helloCountBeforeA1Dispose = hellos.length;
    await cleanupA1();
    await waitFor(
      () =>
        hellos.slice(helloCountBeforeA1Dispose).some(
          (h) => h.directories?.length === 2 && h.directories.includes(dirA),
        ),
      "hello after disposing one of two A refs",
    );

    const helloCountBeforeA2Dispose = hellos.length;
    await cleanupA2();
    await waitFor(
      () =>
        hellos
          .slice(helloCountBeforeA2Dispose)
          .some((h) => h.directories?.length === 1 && h.directories[0] === dirB),
      "hello after last A ref disposed removes A",
    );
    const helloBOnly = hellos[hellos.length - 1];
    assert.deepEqual(helloBOnly.directories, [dirB]);
    assert.equal(dirA in helloBOnly.directoryLoadEpochs, false);

    const helloCountBeforeBDispose = hellos.length;
    await cleanupB();
    await waitFor(
      () =>
        hellos.slice(helloCountBeforeBDispose).some((h) => Array.isArray(h.directories) && h.directories.length === 0),
      "final empty hello after all instances disposed",
    );
    assert.equal(
      globalThis[Symbol.for("claude-mem-paseo-spawn-filter:heartbeat:v4")],
      undefined,
      "heartbeat state cleared after last dispose",
    );
    console.log("PASS multi-location heartbeat refs and load epochs");
  });

  test("migrates an unversioned legacy PATCHED fetch patch on setup", async () => {
    const legacySymbol = Symbol.for("claude-mem-paseo-spawn-filter:fetch-patched");
    const originalCalls = [];
    let oldPatchedCalls = 0;
    const trueOriginal = async (url, init) => {
      originalCalls.push({ url: String(url), init });
      return new Response('{"ok":true,"known":false,"gated":false}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const oldPatched = async () => {
      oldPatchedCalls += 1;
      return new Response("{}", { status: 200 });
    };
    globalThis.fetch = oldPatched;
    globalThis[legacySymbol] = {
      originalFetch: trueOriginal,
      patchedFetch: oldPatched,
      refs: 1,
    };

    let cleanup;
    try {
      cleanup = await companion.setup({ location: { directory: "/tmp/companion-legacy" } });
      assert.notEqual(globalThis.fetch, oldPatched, "new companion replaces legacy fetch patch");
      assert.equal(globalThis[legacySymbol], undefined, "legacy patch symbol removed");
      assert.equal(
        globalThis[Symbol.for("claude-mem-paseo-spawn-filter:fetch-patched:v3")]?.originalFetch,
        trueOriginal,
      );

      const response = await fetch("https://mem.example/api/sessions/observations", {
        method: "POST",
        body: JSON.stringify({ contentSessionId: "ses_legacy", tool_name: "bash" }),
      });
      assert.equal(response.status, 200);
      assert.equal(oldPatchedCalls, 0, "legacy unconditional suppression patch is not called");
      assert.ok(
        originalCalls.some((call) => call.url.endsWith("/api/sessions/observations")),
        "capture falls through to the true original fetch",
      );
    } finally {
      if (cleanup) await cleanup();
      delete globalThis[legacySymbol];
      globalThis.fetch = realFetch;
    }
    assert.equal(globalThis.fetch, realFetch, "cleanup restores original fetch");
    console.log("PASS legacy fetch patch migration");
  });
});
