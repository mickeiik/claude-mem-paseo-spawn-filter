import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT,
  CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS,
  claudeMemSettingsPath,
  readClaudeMemSubagentSettings,
} from "../server/claude-mem-settings.ts";

describe("claude-mem settings follower", () => {
  let tempDir;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), "claude-mem-settings-test-"));
  });

  after(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  function writeSettings(name, content) {
    const dir = join(tempDir, name);
    mkdirSync(dir, { recursive: true });
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, content);
    return settingsPath;
  }

  test("settings path follows CLAUDE_MEM_DATA_DIR and ~/.claude-mem default", () => {
    assert.equal(
      claudeMemSettingsPath({ env: {}, home: "/tmp/home" }),
      "/tmp/home/.claude-mem/settings.json",
    );
    assert.equal(
      claudeMemSettingsPath({ env: { CLAUDE_MEM_DATA_DIR: "/tmp/mem" }, home: "/tmp/home" }),
      "/tmp/mem/settings.json",
    );
    assert.equal(
      claudeMemSettingsPath({ env: { CLAUDE_MEM_DATA_DIR: "~/custom-mem" }, home: "/tmp/home" }),
      "/tmp/home/custom-mem/settings.json",
    );
  });

  test("missing settings file uses claude-mem defaults (both false)", () => {
    const settingsPath = join(tempDir, "missing", "settings.json");
    assert.deepEqual(readClaudeMemSubagentSettings({ env: {}, settingsPath }), {
      skipObservations: false,
      skipContext: false,
    });
  });

  test("reads flat booleans and strings with trimmed case-insensitive true matching", () => {
    const settingsPath = writeSettings(
      "flat",
      JSON.stringify({
        [CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS]: true,
        [CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT]: "false",
      }),
    );
    assert.deepEqual(readClaudeMemSubagentSettings({ env: {}, settingsPath }), {
      skipObservations: true,
      skipContext: false,
    });

    const settingsPath2 = writeSettings(
      "strings",
      JSON.stringify({
        [CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS]: " TRUE ",
        [CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT]: "true",
      }),
    );
    assert.deepEqual(readClaudeMemSubagentSettings({ env: {}, settingsPath: settingsPath2 }), {
      skipObservations: true,
      skipContext: true,
    });
  });

  test("supports legacy nested env object", () => {
    const settingsPath = writeSettings(
      "nested",
      JSON.stringify({
        env: {
          [CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS]: "true",
          [CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT]: false,
          OTHER_KEY: "ignored",
        },
      }),
    );
    assert.deepEqual(readClaudeMemSubagentSettings({ env: {}, settingsPath }), {
      skipObservations: true,
      skipContext: false,
    });
  });

  test("environment variables override file values, including disabling true", () => {
    const settingsPath = writeSettings(
      "override",
      JSON.stringify({
        [CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS]: "true",
        [CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT]: "true",
      }),
    );
    assert.deepEqual(
      readClaudeMemSubagentSettings({
        env: {
          [CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS]: "false",
          [CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT]: "",
        },
        settingsPath,
      }),
      { skipObservations: false, skipContext: false },
    );
    assert.deepEqual(
      readClaudeMemSubagentSettings({
        env: {
          [CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS]: "true",
          [CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT]: "true",
        },
        settingsPath: join(tempDir, "missing", "settings.json"),
      }),
      { skipObservations: true, skipContext: true },
    );
  });

  test("re-reads changed settings file between calls", () => {
    const settingsPath = writeSettings(
      "reread",
      JSON.stringify({
        [CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS]: "false",
        [CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT]: "false",
      }),
    );
    assert.deepEqual(readClaudeMemSubagentSettings({ env: {}, settingsPath }), {
      skipObservations: false,
      skipContext: false,
    });
    writeFileSync(
      settingsPath,
      JSON.stringify({
        [CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS]: "true",
        [CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT]: "true",
      }),
    );
    assert.deepEqual(readClaudeMemSubagentSettings({ env: {}, settingsPath }), {
      skipObservations: true,
      skipContext: true,
    });
    writeFileSync(
      settingsPath,
      JSON.stringify({
        [CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS]: "true",
        [CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT]: "false",
      }),
    );
    assert.deepEqual(readClaudeMemSubagentSettings({ env: {}, settingsPath }), {
      skipObservations: true,
      skipContext: false,
    });
  });

  test("malformed or non-object JSON falls back to defaults plus env overrides", () => {
    const malformed = writeSettings("malformed", "{not json");
    assert.deepEqual(readClaudeMemSubagentSettings({ env: {}, settingsPath: malformed }), {
      skipObservations: false,
      skipContext: false,
    });
    assert.deepEqual(
      readClaudeMemSubagentSettings({
        env: { [CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT]: "true" },
        settingsPath: malformed,
      }),
      { skipObservations: false, skipContext: true },
    );
    const arrayPath = writeSettings("array", "[]");
    assert.deepEqual(readClaudeMemSubagentSettings({ env: {}, settingsPath: arrayPath }), {
      skipObservations: false,
      skipContext: false,
    });
  });
});
