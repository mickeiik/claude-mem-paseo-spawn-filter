# claude-mem-paseo-spawn-filter

A server-only [Paseo](https://paseo.sh) plugin that extends the
[claude-mem](https://github.com/thedotmack/claude-mem) OpenCode plugin. It
supplies Paseo session provenance so claude-mem's subagent skip settings also
apply to Paseo agents spawned by another agent—and to background helper
agents. User-launched root agents and sessions outside Paseo are unchanged.

The Paseo plugin has **no settings of its own**. It follows the claude-mem
OpenCode plugin's settings: configure claude-mem, and this plugin follows the
values it finds. It captures nothing and injects nothing.

## Scope and supported provider

- **Supported provider: OpenCode only (V2 plugin API)** — live-tested with
  Paseo 0.23.3 / OpenCode 2.7.0 / claude-mem 18.4.0 plugin (2026-01-02; earlier
  baseline: Paseo 0.21.3 / OpenCode 2.5.1 / claude-mem 17.11.0).
- **claude-mem settings are the single source of truth.** On each open/verdict
  the plugin reads claude-mem's own settings:
  - `$CLAUDE_MEM_DATA_DIR/settings.json`, otherwise
    `~/.claude-mem/settings.json`;
  - flat `CLAUDE_MEM_*` keys (legacy nested `env` also supported), boolean or
    string values, trimmed case-insensitive `"true"` enables;
  - defaults `false` for both flags, file values override defaults, process
    environment variables override the file;
  - edits apply at runtime without reloading the Paseo plugin.
- **Flags followed:**

  | claude-mem setting | Default | Effect on Paseo spawned/background sessions when `true` |
  | --- | --- | --- |
  | `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS` | `false` | Suppress all capture: session init, user prompts, tool observations, summaries. |
  | `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT` | `false` | Strip injected `<claude-mem-context>` blocks from system prompts and user messages (including semantic recall). |

  Both flags are independent. Example configuration in claude-mem's
  `settings.json`:

  ```json
  {
    "CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS": "true",
    "CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT": "false"
  }
  ```

  That combination suppresses memory capture for spawned/background agents
  while still injecting memory context and leaving claude-mem memory tools
  working. With both flags `false` (the claude-mem defaults), the Paseo plugin
  is a no-op for spawned/background agents. Memory tools are not disabled by
  either flag, matching claude-mem's OpenCode plugin behavior.
- `CLAUDE_MEM_SKIP_AGENT_TYPES` is not mapped: Paseo-spawned agents are
  top-level sessions with no claude-mem subagent agent type. Other claude-mem
  settings are outside this plugin's scope.
- **Other Paseo providers are unsupported and intentionally untouched.** Their
  opens pass through unchanged; there is no provider-specific companion,
  session-id mapping, launch wrap, or environment rewriting.
- `server/providers/` is an internal adapter seam; only OpenCode is implemented
  and registered now. Paseo compatibility range: `>=0.21.3` (manifest minimum,
  no upper bound; not a runtime guarantee).

## Behavior

- **Applies to:** spawned agents (`parentAgentId != null`), background agents,
  Paseo internal/non-persisted helper agents, and agents in background
  workspaces. Classification uses positive provenance only; titles, prompt text,
  and unknown sessions never gate a session. Session IDs are remapped when an
  existing agent gets a new provider session. **Never applies to:** normal
  user-launched root agents or sessions outside Paseo.
- **OpenCode enforcement path:** the plugin auto-installs its companion into
  `~/.config/opencode/plugins/claude-mem-paseo-spawn-filter.js`; OpenCode
  servers load it at their next prompt (tested without restart on 2.5.1 and
  2.7.0; upstream does not promise restart-free loading).
  - On each session the companion asks the plugin's loopback verdict endpoint
    for the Paseo classification and claude-mem's two skip flags.
  - Capture is suppressed in-process only when the session is spawned/background
    and `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS=true`.
  - Context blocks are stripped only when the session is spawned/background and
    `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true`.
  - There is no wrapper, dedicated server, discard listener, or
    `CLAUDE_MEM_WORKER_URL` environment rewriting. If the companion never
    loads, the open proceeds unchanged (fail-open, counted normally) and the
    user is notified.
- **Fail-open notifications** are best-effort and rate-limited (5 minutes per
  reason and cwd for fail-open alerts; companion coverage failure once per
  cwd+mtime per process). Delivery is not guaranteed.

## Notifications

The plugin sends short, best-effort OS notifications through Paseo; Paseo keeps
no in-app notification history. Messages are intentionally brief so they fit
desktop notification toasts—full details are in the plugin logs
(`paseo plugin logs claude-mem-paseo-spawn-filter`) and the Paseo daemon log.

- **OpenCode companion is not loading** — the refresh-assisted bootstrap could
  not prove the companion loaded for that directory, so spawned/background
  OpenCode agents are not filtered there until fixed. Check the companion file
  in the OpenCode plugins directory and the plugin logs.
- **claude-mem gate failed open** — `agent.open.before` errored or an agent
  could not be classified, so the open proceeded unfiltered and its claude-mem
  traffic may be recorded. When the affected agent is known, clicking the
  notification opens it in Paseo. Check the plugin logs.

## Detaching a spawned agent

`paseo agent detach <agent-id>` clears the parent label; the agent is treated as
a root from its next session open. Capture and context follow the ordinary root
rules again; buffered suppressed capture posts flush when capture is allowed.
No reload is required for companion-covered sessions.

Agents launched by an older plugin version that used the removed launch-wrap
fallback may still carry a discard `CLAUDE_MEM_WORKER_URL` in their environment.
Reload those agents after upgrading (idle window; reload interrupts a running
turn):

```bash
paseo agent reload <agent-id>
```

## Install, update, and rollback

Prerequisite: enable Paseo's global **Enable plugins** setting. Paseo plugins run
unsandboxed with your user privileges; review this repository before installing.

The install examples below pin the `v0.2.4` release tag.

Install or update a tagged release (release validation requires the exact
`github:mickeiik/claude-mem-paseo-spawn-filter` source and a `--ref v...`
example in this file):

```bash
paseo plugin install github:mickeiik/claude-mem-paseo-spawn-filter --ref v0.2.4
paseo plugin update claude-mem-paseo-spawn-filter --ref v0.2.4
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

There are no plugin settings to configure in Paseo. Configure
`~/.claude-mem/settings.json` (or `$CLAUDE_MEM_DATA_DIR/settings.json`) for
claude-mem.

**Rollback:** run `paseo plugin disable claude-mem-paseo-spawn-filter` or
`paseo plugin remove claude-mem-paseo-spawn-filter`. Cleanup removes the
companion only when it is still byte-identical to the shipped file (or, if the
plugin directory could not resolve, carries its marker); otherwise delete a
modified copy manually. Plugin data under
`~/.paseo/plugin-data/claude-mem-paseo-spawn-filter/` (`registry.json`,
`gate-token`) is not removed by cleanup—see the
[retirement runbook](docs/maintenance.md).

## Status and verification

- Latest live-tested stack: Paseo 0.23.3 / OpenCode 2.7.0 / claude-mem 18.4.0
  plugin (2026-01-02; plugin source `d265e47`, released in `v0.2.3`). Earlier
  baseline: Paseo 0.21.3 / OpenCode 2.5.1 / claude-mem 17.11.0 plugin.
- 2026-01-02 disposable live-check (Paseo 0.23.3, OpenCode 2.7.0, claude-mem
  plugin+worker 18.4.0, isolated environment with deterministic local
  OpenAI-compatible mock model/observer): install/status, helper-like root
  control, four flag combinations on spawned and background-workspace agents
  with semantic injection `false`/`true`, memory tools, runtime settings edits
  + buffered capture flush, internal/non-persisted helper provenance, session-id
  remap with bounded alias, companion-missing fail-open notification, modified
  companion preservation, and disable/re-enable cleanup all passed.
- 2026-12-16 disposable live-check (plugin 0.2.0, Paseo 0.21.3, OpenCode 2.5.1,
  claude-mem plugin+worker 17.11.0): four flag combinations on spawned sessions
  plus a `background:true` helper, root controls, semantic injection
  `false`/`true`, runtime settings edits + buffered capture flush,
  directory-scoped companion coverage, companion-missing fail-open notification
  with normal traffic, and disable/re-enable cleanup all passed.
- `npm run typecheck` (against `@getpaseo/plugin` 0.23.2) and `npm test` (77
  tests) pass for plugin 0.2.4; `npm pack --dry-run` passes. The 0.2.4 change
  only shortens notification copy and adds a click target to fail-open
  notifications, so the 2026-01-02 live-check remains the latest recorded live
  verification. See [docs/maintenance.md](docs/maintenance.md) for the recorded
  evidence, version matrix, maintenance/live-check details, and optional
  copy-ready prompts in [docs/maintenance/LLM/README.md](docs/maintenance/LLM/README.md).
- [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
