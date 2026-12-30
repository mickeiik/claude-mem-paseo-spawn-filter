import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const { resolveVerdict } = await import("../server/listener.ts");
const { readClaudeMemSubagentSettings } = await import(
  "../server/claude-mem-settings.ts"
);

describe("gate verdict listener", () => {
  let tempDir;
  let settingsPath;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), "claude-mem-listener-test-"));
    settingsPath = join(tempDir, "settings.json");
  });

  after(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("re-reads claude-mem settings between verdict requests without reload", async () => {
    const registry = {
      findBySessionId: (sessionId) =>
        sessionId === "ses_spawned"
          ? { parentAgentId: "parent-1", background: false }
          : undefined,
      findIdBySessionId: (sessionId) =>
        sessionId === "ses_spawned" ? "agent-spawned" : null,
      recentPendingMappingCount: () => 0,
    };
    const readSettings = () =>
      readClaudeMemSubagentSettings({ env: {}, settingsPath });
    const verdict = (sessionId = "ses_spawned") =>
      resolveVerdict(sessionId, {
        registry,
        readSettings,
        deadlineMs: 1,
        logVerdict: false,
      });

    writeFileSync(
      settingsPath,
      JSON.stringify({
        CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS: "false",
        CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT: "false",
      }),
    );
    assert.deepEqual(await verdict(), {
      gated: true,
      known: true,
      agentId: "agent-spawned",
      skipObservations: false,
      skipContext: false,
    });

    writeFileSync(
      settingsPath,
      JSON.stringify({
        CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS: "true",
        CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT: "false",
      }),
    );
    assert.deepEqual(await verdict(), {
      gated: true,
      known: true,
      agentId: "agent-spawned",
      skipObservations: true,
      skipContext: false,
    });

    writeFileSync(
      settingsPath,
      JSON.stringify({
        CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS: "false",
        CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT: "true",
      }),
    );
    assert.deepEqual(await verdict(), {
      gated: true,
      known: true,
      agentId: "agent-spawned",
      skipObservations: false,
      skipContext: true,
    });

    assert.deepEqual(await verdict("ses_root"), { gated: false, known: false });
  });

  test("waits for a pending session remap and preserves old aliases", async () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS: "true",
        CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT: "true",
      }),
    );
    let currentSession = "ses_old";
    let pending = true;
    const entry = { parentAgentId: "parent-1", background: false };
    const registry = {
      findBySessionId: (sessionId) =>
        sessionId === currentSession || sessionId === "ses_old" ? entry : undefined,
      findIdBySessionId: (sessionId) =>
        sessionId === currentSession || sessionId === "ses_old" ? "agent-remap" : null,
      recentPendingMappingCount: () => (pending ? 1 : 0),
    };
    const readSettings = () =>
      readClaudeMemSubagentSettings({ env: {}, settingsPath });
    setTimeout(() => {
      currentSession = "ses_new";
      pending = false;
    }, 120);
    const verdict = await resolveVerdict("ses_new", {
      registry,
      readSettings,
      deadlineMs: 1_000,
      logVerdict: false,
    });
    assert.deepEqual(verdict, {
      gated: true,
      known: true,
      agentId: "agent-remap",
      skipObservations: true,
      skipContext: true,
    });
    assert.equal(registry.findBySessionId("ses_old"), entry);
  });
});
