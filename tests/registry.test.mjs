import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { createRegistry } = await import("../server/registry.ts");

async function waitFor(predicate, message, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

describe("registry", { concurrency: false }, () => {
  let tempDir;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), "claude-mem-registry-test-"));
  });

  after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("migrates v1 entries and persists v2 fields", async () => {
    const dir = mkdtempSync(join(tempDir, "migrate-"));
    writeFileSync(
      join(dir, "registry.json"),
      JSON.stringify({
        version: 1,
        agents: [
          {
            id: "legacy-agent",
            parentAgentId: null,
            background: true,
            seenAt: "2026-01-01T00:00:00.000Z",
            sessionId: "ses_legacy",
          },
        ],
      }),
    );
    const registry = createRegistry(dir);
    const entry = registry.get("legacy-agent");
    assert.equal(entry.background, true);
    assert.equal(entry.rawBackground, true);
    assert.equal(entry.workspaceBackground, false);
    assert.equal(entry.internal, false);
    assert.equal(entry.sessionId, "ses_legacy");

    assert.equal(registry.setSessionId("legacy-agent", "ses_new"), true);
    await waitFor(() => {
      try {
        const saved = JSON.parse(readFileSync(join(dir, "registry.json"), "utf8"));
        return saved.version === 2 && saved.agents[0].sessionId === "ses_new";
      } catch {
        return false;
      }
    }, "v2 registry persisted");
    const saved = JSON.parse(readFileSync(join(dir, "registry.json"), "utf8"));
    assert.deepEqual(saved.agents[0].previousSessionIds, ["ses_legacy"]);
  });

  test("derived gating survives raw background-false events", () => {
    const dir = mkdtempSync(join(tempDir, "sticky-"));
    const registry = createRegistry(dir);
    registry.recordEvent("agent-bg", null, false);
    assert.equal(registry.markWorkspaceBackground("agent-bg"), true);
    assert.equal(registry.get("agent-bg").background, true);
    assert.equal(registry.get("agent-bg").workspaceBackground, true);

    registry.recordEvent("agent-bg", null, false);
    assert.equal(registry.get("agent-bg").background, true);
    assert.equal(registry.get("agent-bg").workspaceBackground, true);

    registry.recordEvent("agent-internal", null, false);
    assert.equal(registry.markInternal("agent-internal"), true);
    registry.recordEvent("agent-internal", null, false);
    assert.equal(registry.get("agent-internal").background, true);
    assert.equal(registry.get("agent-internal").internal, true);
  });

  test("session remapping retains bounded aliases", () => {
    const dir = mkdtempSync(join(tempDir, "remap-"));
    const registry = createRegistry(dir);
    registry.recordEvent("agent-1", "parent-1", false);
    assert.equal(registry.setSessionId("agent-1", "ses_old"), true);
    assert.equal(registry.setSessionId("agent-1", "ses_new"), true);
    const entry = registry.get("agent-1");
    assert.equal(entry.sessionId, "ses_new");
    assert.deepEqual(entry.previousSessionIds, ["ses_old"]);
    assert.equal(registry.findBySessionId("ses_new"), entry);
    assert.equal(registry.findBySessionId("ses_old"), entry);
    assert.equal(registry.findIdBySessionId("ses_old"), "agent-1");

    for (let index = 0; index < 12; index += 1) {
      registry.setSessionId("agent-1", `ses_${index}`);
    }
    assert.equal(registry.get("agent-1").previousSessionIds.length, 8);
  });

  test("pending mapping count includes remaps", () => {
    const dir = mkdtempSync(join(tempDir, "pending-"));
    const registry = createRegistry(dir);
    registry.recordEvent("agent-2", null, false);
    assert.equal(registry.recentPendingMappingCount(), 1);
    registry.setSessionId("agent-2", "ses_one");
    assert.equal(registry.recentPendingMappingCount(), 0);

    registry.markMappingPending("agent-2", true);
    assert.equal(registry.recentPendingMappingCount(), 1);
    registry.setSessionId("agent-2", "ses_two");
    assert.equal(registry.recentPendingMappingCount(), 0);
  });
});
