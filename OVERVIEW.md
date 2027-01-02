# Overview

claude-mem-paseo-spawn-filter is a server-only Paseo extension of the claude-mem OpenCode plugin.
It supplies Paseo provenance so claude-mem's subagent skip settings also cover Paseo agents spawned
by another agent and background helper agents. User-launched roots and sessions outside Paseo stay
unchanged. It captures nothing and injects nothing, and it has no Paseo settings of its own.

## Scope and support

- **Supported provider: OpenCode only (V2 plugin API)** — live-tested with Paseo 0.23.3 / OpenCode 2.7.0 / claude-mem 18.4.0 plugin (2026-01-02; earlier baseline: Paseo 0.21.3 / OpenCode 2.5.1 / claude-mem 17.11.0).
- **No Paseo settings: follows claude-mem.** Reads `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS` and
  `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT` from claude-mem's `$CLAUDE_MEM_DATA_DIR/settings.json` (else
  `~/.claude-mem/settings.json`) using claude-mem's flat/legacy-nested parsing, env overrides, and
  `false` defaults, re-reading at runtime. Both flags are independent; with both `false` the plugin is
  a no-op for spawned/background agents. Memory tools are not disabled. `CLAUDE_MEM_SKIP_AGENT_TYPES`
  is not mapped (top-level Paseo sessions have no claude-mem agent type).
- Other Paseo providers are unsupported and intentionally untouched: opens pass through unchanged,
  with no provider-specific companion, session-id mapping, launch wrap, or environment rewriting.
- `server/providers/` is an internal seam (OpenCode only). Compatible Paseo range: `>=0.21.3` (manifest minimum, no upper bound).

## OpenCode behavior

- Installs `~/.config/opencode/plugins/claude-mem-paseo-spawn-filter.js`; servers load it at the
  next prompt (no restart-free loading guarantee).
- The companion asks the loopback verdict for session classification plus claude-mem's two skip
  flags, then suppresses capture only for spawned/background + `skipObservations`, and strips
  `<claude-mem-context>` from system prompts and user messages only for spawned/background +
  `skipContext`. Classification uses positive provenance (parent label, agent background,
  background workspace, or an internal-agent snapshot) and remaps changed session IDs with bounded
  aliases; titles, prompt text, and unknown sessions never gate a session. There is no wrapper,
  dedicated server, discard listener, or env rewriting; if the companion does not load, traffic
  fails open (normal count) and the user is notified.

Detaching makes an agent a root from its next open; native companion-covered sessions resume
capture/context behavior without reload, and buffered suppressed capture flushes when capture is
allowed. Agents launched by older versions with the removed launch-wrap discard environment need
`paseo agent reload <agent-id>` after upgrading. Cleanup removes the companion only if still ours;
plugin data is retained.

See [README](README.md) for install/rollback, [docs/maintenance.md](docs/maintenance.md) for the
maintenance invariants, live checks and retirement, and [CHANGELOG.md](CHANGELOG.md) for history.
MIT licensed.
