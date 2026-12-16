import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The Paseo plugin has no settings of its own: it follows claude-mem's
// OpenCode plugin settings. Match claude-mem's read-only settings resolution:
// - file: $CLAUDE_MEM_DATA_DIR/settings.json, else ~/.claude-mem/settings.json
// - flat CLAUDE_MEM_* keys, or a legacy nested `env` object
// - defaults false, then file values, then process environment overrides
// - only trimmed case-insensitive "true" enables a flag

export const CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS = "CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS";
export const CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT = "CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT";

export type ClaudeMemSubagentSettings = {
  skipObservations: boolean;
  skipContext: boolean;
};

export type ClaudeMemSettingsOptions = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  settingsPath?: string;
};

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  if (process.platform === "win32" && value.startsWith("~\\")) {
    return join(home, value.slice(2));
  }
  return value;
}

function claudeMemDataDir(env: NodeJS.ProcessEnv, home: string): string {
  const fromEnv = typeof env.CLAUDE_MEM_DATA_DIR === "string" ? env.CLAUDE_MEM_DATA_DIR.trim() : "";
  return fromEnv ? expandHome(fromEnv, home) : join(home, ".claude-mem");
}

export function claudeMemSettingsPath(options: ClaudeMemSettingsOptions = {}): string {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  return join(claudeMemDataDir(env, home), "settings.json");
}

function readSettingsObject(settingsPath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, "")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const nestedEnv = record.env;
    if (
      nestedEnv &&
      typeof nestedEnv === "object" &&
      !Array.isArray(nestedEnv) &&
      Object.keys(nestedEnv).some((key) => key.startsWith("CLAUDE_MEM_"))
    ) {
      return nestedEnv as Record<string, unknown>;
    }
    return record;
  } catch {
    return {};
  }
}

function enabled(value: unknown): boolean {
  return String(value ?? "").trim().toLowerCase() === "true";
}

export function readClaudeMemSubagentSettings(
  options: ClaudeMemSettingsOptions = {},
): ClaudeMemSubagentSettings {
  const env = options.env ?? process.env;
  const settingsPath = options.settingsPath ?? claudeMemSettingsPath(options);
  const file = readSettingsObject(settingsPath);
  const resolve = (key: string): boolean =>
    env[key] !== undefined ? enabled(env[key]) : enabled(file[key]);
  return {
    skipObservations: resolve(CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS),
    skipContext: resolve(CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT),
  };
}
