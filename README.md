# claude-mem-paseo-spawn-filter

A server-only [Paseo](https://paseo.sh) plugin that keeps Paseo agents spawned by
another agent—and background helper agents—from being counted as memory sessions
by [claude-mem](https://github.com/thedotmack/claude-mem). User-launched root
agents and sessions outside Paseo are unchanged.

It is not a claude-mem integration: it captures nothing and injects nothing.
claude-mem's OpenCode plugin must already be installed and configured. Gated
sessions receive no memory index because their traffic never reaches the worker.

## Scope and supported provider

- **Supported provider: OpenCode only** — live-tested with Paseo 0.21.3 /
  OpenCode 2.5.1 / claude-mem 17.11.0 plugin.
- **Required claude-mem configuration: `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true`.**
  Paseo-spawned agents are top-level provider sessions, so claude-mem cannot
  classify them as native subagents and its native skip behavior does not apply.
  This plugin supplies that missing Paseo-side enforcement—nothing broader.
  Using it without `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true` does not make sense.
- **Runtime is unconditional once enabled.** The plugin does not read or follow
  claude-mem subagent env flags (`CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT`,
  `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS`, `CLAUDE_MEM_SKIP_AGENT_TYPES`).
  Enabling/disabling the plugin is the opt-in/opt-out.
- **Other Paseo providers are unsupported and not live-tested**, with no
  provider-specific companion, session-id mapping, or support guarantee. Their
  opens pass through unchanged/fail open unless the internal generic
  launchWrap+wrap/discard fallback happens to apply (requires Paseo `launchWrap`
  support and a claude-mem client that honors `CLAUDE_MEM_WORKER_URL` from the
  launch environment). That internal fallback is not provider support or a
  supported feature.
- `server/providers/` is an internal adapter seam; only OpenCode is implemented
  and registered now. Paseo compatibility range: `>=0.21.3 <0.22.0` (manifest
  range, not a runtime guarantee).

## Behavior

- **Drop:** spawned agents (`parentAgentId != null`) and `background` helpers.
- **Keep:** user-launched root agents and sessions outside Paseo.
- **Gated OpenCode sessions:**
  - The plugin auto-installs the companion into
    `~/.config/opencode/plugins/claude-mem-paseo-spawn-filter.js`; OpenCode
    servers load it at their next prompt (tested without restart on 2.5.1;
    upstream does not promise restart-free loading).
  - On a companion-covered shared server, the companion suppresses capture
    in-process via session-id verdicts. Coverage uses refresh-assisted
    bootstrap, with launch-wrap/discard-listener fallback when needed.
  - It strips `<claude-mem-context>` blocks from both system prompts and user
    messages (including semantic recall).
  - It blanks `claude_mem_search`, `claude_mem_timeline`, and
    `claude_mem_get_observations` tool results.
  - No observations reach the worker; gated sessions are not memory-fed.
- **Fail-open notifications** are best-effort and rate-limited (5 minutes per
  reason and cwd for fail-open alerts; companion coverage failure once per
  cwd+mtime per process). Delivery is not guaranteed.

## Detaching a spawned agent

`paseo agent detach <agent-id>` clears the parent label; the agent is treated as
a root from its next session open. Companion-covered sessions resume capture
without reload. A detached agent previously opened with the launch-wrap fallback
keeps its discard environment until the provider session is reopened:

```bash
paseo agent detach <agent-id>
paseo agent reload <agent-id>
```

Reload while idle; reload interrupts a running turn. Background helpers remain
dropped after detach.

## Install, update, and rollback

Prerequisite: enable Paseo's global **Enable plugins** setting. Paseo plugins run
unsandboxed with your user privileges; review this repository before installing.

Install or update a tagged release (release validation requires the exact
`github:mickeiik/claude-mem-paseo-spawn-filter` source and a `--ref v...`
example in this file):

```bash
paseo plugin install github:mickeiik/claude-mem-paseo-spawn-filter --ref v0.1.1
paseo plugin update claude-mem-paseo-spawn-filter --ref v0.1.1
paseo plugin ls
paseo plugin logs claude-mem-paseo-spawn-filter
```

`--ref` pins the revision selected for that install or update. Plain
`paseo plugin update` follows default HEAD and may propose unreleased code; pass
`--ref` on updates to stay on a tag.

Local checkout development:

```bash
cd /path/to/claude-mem-paseo-spawn-filter
npm ci && npm run typecheck && npm test
paseo plugin install /path/to/claude-mem-paseo-spawn-filter
```

**Rollback:** run `paseo plugin disable claude-mem-paseo-spawn-filter` or
`paseo plugin remove claude-mem-paseo-spawn-filter`. Cleanup removes the
companion only when it is still byte-identical to the shipped file (or, if the
plugin directory could not resolve, carries its marker); otherwise delete a
modified copy manually. Plugin data under
`~/.paseo/plugin-data/claude-mem-paseo-spawn-filter/` (`registry.json`,
`gate-token`) is not removed by cleanup—see the
[retirement runbook](docs/maintenance.md).

## Status and verification

- Live-tested with Paseo 0.21.3 / OpenCode 2.5.1 / claude-mem 17.11.0 plugin.
- 2026-12-16: semantic recall guard live-verified with claude-mem 17.11.0 plugin
  and OpenCode 2.5.1 (gated sessions received no recalled context; root control
  did). Earlier checks covered spawn suppression, detach/reload, companion
  loading, and wrap fallback.
- Newer upstream versions are not live-tested. See
  [docs/maintenance.md](docs/maintenance.md) for the version matrix, maintenance
  and live-check details, and optional copy-ready prompts in
  [docs/maintenance/LLM/README.md](docs/maintenance/LLM/README.md).
- [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
