# Overview

claude-mem-paseo-spawn-filter is a server-only Paseo plugin that keeps spawned or background Paseo
agents from being counted as memory sessions by claude-mem. User-launched roots and sessions
outside Paseo stay unchanged. It is not a claude-mem integration: claude-mem's OpenCode plugin
must already be installed and configured; gated sessions receive no memory index.

## Scope and support

- **Supported provider: OpenCode only** — live-tested with Paseo 0.21.3 / OpenCode 2.5.1 / claude-mem 17.11.0 plugin.
- **Required claude-mem configuration: `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true`.** Paseo-spawned
  agents are top-level sessions, so claude-mem cannot classify them as native subagents; this
  plugin supplies that missing Paseo-side enforcement—nothing broader. Using it without the flag
  does not make sense.
- Once enabled, filtering is unconditional and does not read/follow claude-mem subagent env flags
  (`CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT`, `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS`,
  `CLAUDE_MEM_SKIP_AGENT_TYPES`). Disable or remove the plugin to restore normal capture.
- Other Paseo providers are unsupported and not live-tested, with no support guarantee. They fail
  open unchanged unless the internal generic launchWrap+wrap/discard fallback happens to apply
  (Paseo reports `launchWrap` support and the client honors `CLAUDE_MEM_WORKER_URL`); that fallback
  is not provider support or a supported feature.
- `server/providers/` is an internal seam (OpenCode only, implemented and registered now). Compatible Paseo range: `>=0.21.3 <0.22.0`.

## OpenCode behavior

- Installs `~/.config/opencode/plugins/claude-mem-paseo-spawn-filter.js`; servers load it at the
  next prompt (no restart-free loading guarantee).
- Suppresses capture in-process on companion-covered shared servers via session-id verdicts, with
  refresh-assisted bootstrap and launch-wrap/discard fallback when coverage is unproven.
- Strips `<claude-mem-context>` from system prompts and user messages, blanks `claude_mem_search`,
  `claude_mem_timeline`, and `claude_mem_get_observations` tool results, and keeps observations
  from reaching the worker.

Detaching makes an agent a root from its next open; a previously wrapped session needs
`paseo agent reload <agent-id>` to resume capture. Cleanup removes the companion only if still
ours; plugin data is retained.

See [README](README.md) for install/rollback, [docs/maintenance.md](docs/maintenance.md) for live checks and retirement, and [CHANGELOG.md](CHANGELOG.md) for history. MIT licensed.
