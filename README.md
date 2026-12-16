# claude-mem-paseo-spawn-filter

A server-only [Paseo](https://paseo.sh) plugin that stops **Paseo agents spawned by
another agent** from being counted as independent memory sessions by
[claude-mem](https://github.com/thedotmack/claude-mem), while keeping agents the
user launched themselves and sessions outside Paseo unchanged. OpenCode is the
only provider tested end-to-end; unknown/non-OpenCode providers fail open
unchanged when `launchWrap` is unavailable or unknown.

This is not a claude-mem integration. The proper integrations (the Claude Code
hooks, the OpenCode plugin) capture tool calls and inject memory from a worker;
this plugin does neither. Its only job is to keep sessions of agent-spawned Paseo
agents from reaching the worker at all, so gated agents receive no memory index
either. It is unconditional by design: it does not follow
`CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS`, which governs a different layer.
Installing and enabling it is the opt-in; `paseo plugin disable` (or `remove`) is
the opt-out. It assumes a claude-mem client integration for the agent's provider
is already installed and configured on the host (the OpenCode plugin, in the
tested setup).

## Why

claude-mem captures every session that reaches the worker (CT 124 on the
home server; see `claude-mem/` in the `pve-tools` repo). In a Paseo orchestrated
workflow that includes agents the orchestrator spawned (builders, workstreams,
reviewers, audit agents) — organisationally subagents, but technically top-level
Paseo sessions with their own memory records, duplicating and fragmenting what the
launching session already captures.

A provider-side claude-mem client (for example the OpenCode plugin) cannot express
this: it never sends agent provenance, and provider sessions carry no parent link
for Paseo spawns. Paseo itself knows exactly
who spawned whom (`parentAgentId` on every lifecycle hook payload), so this filter
lives here, at the Paseo level, rather than inside a provider.

## Semantics

- **Drop** (not counted, no observer cost): Paseo agents with `parentAgentId != null`,
  and `background` helper agents. This applies end-to-end to OpenCode agents, and
  to other providers only when Paseo reports launch-wrap support; otherwise those
  opens fail open unchanged (see Providers).
- **Keep**: user-launched Paseo agents (roots in the UI), for any provider, and
  sessions outside Paseo (interactive OpenCode sessions, for example).
- **Not an integration**: it captures nothing and injects nothing. Gated agents
  also receive no memory index, because their claude-mem traffic is discarded
  locally (companion interception on the shared server, or the discard
  listener under the launch wrap) instead of reaching the worker.
- **Unconditional**: it does not follow `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS` or
  `CLAUDE_MEM_SKIP_AGENT_TYPES`, which govern native subagent observations at a
  different layer. Installing and enabling the plugin is the opt-in;
  `paseo plugin disable` (or `remove`) is the opt-out.
- **Providers**: OpenCode is the only provider tested end-to-end (Paseo 0.21.3 /
  OpenCode 2.5.1, 2026-12-15). For unknown/non-OpenCode providers this plugin
  fails open unchanged when `launchWrap` support is unavailable or unknown; it
  only wraps when Paseo reports `launchWrap` support, and that provider's
  claude-mem client must take the worker URL from the environment. Other
  providers are not live-tested.
- **OpenCode companion (automatic)**: for the opencode provider, this plugin
  automatically installs a small companion plugin
  (`companion/claude-mem-paseo-spawn-filter.js`) into the OpenCode plugins
  directory next to claude-mem. Tested on Paseo 0.21.3 / OpenCode 2.5.1:
  OpenCode servers loaded it at their next prompt without a restart; upstream
  does not promise restart-free plugin loading, and OpenCode docs note unwatched
  local dependencies may need a restart. Gated OpenCode sessions then run on the
  shared server with capture suppressed in-process, instead of each getting a
  dedicated server. With coverage unproven, the first gated open triggers a
  provider refresh for its own cwd (which loads the companion for that
  location) and re-checks before deciding; the launch-wrap fallback applies
  only if that still yields no heartbeat.
- **Compatibility**: requires Paseo `>=0.21.3 <0.22.0` (manifest range; not a
  runtime guarantee). Latest recorded live verification: Paseo 0.21.3 /
  OpenCode 2.5.1 on 2026-12-15; newer upstream versions were not live-tested.
- OpenCode-internal Task children (`explore`/`general` inside a session) are *not*
  this plugin's concern; the CT 124 filter (`pve-tools`, `claude-mem-filter`) drops
  those centrally for interactive sessions.

## Detaching a spawned agent

Detaching clears the agent's `paseo.parent-agent-id` label; the plugin notices the
change and treats the agent as a root from its next session open onward.

**Companion-covered sessions:** no reload is needed for capture to resume.
The next prompt force-revalidates the verdict (now root), captures live, and
flushes the first turn's buffered posts to the worker in order.

**Wrapped sessions:** `paseo agent detach` does not reopen an already-running
provider session. A detached agent that was opened while linked via the wrap
fallback is still running on its dedicated wrapped session, its
`CLAUDE_MEM_WORKER_URL` pointing at the discard listener, so claude-mem keeps
ignoring its turns until that session is reopened. The plugin never forces a
reload, and discarded turns on that path are not retroactively recorded.

If you detach an agent and want claude-mem to capture it like a user-launched root
session, reload it once after detaching:

```bash
paseo agent detach <agent-id>
paseo agent reload <agent-id>   # restarts the provider session without the filter wrap
```

Prefer reloading while the agent is idle: `reload` interrupts a running turn. After
the reload, subsequent turns are captured normally. Background helper agents remain
dropped even after detach, because their `background` flag is fixed at creation.

## How

1. The plugin maintains a registry `agentId → {parentAgentId, background}` from
   lifecycle hooks and `agent_update` events, seeded at first hook via the internal
   daemon client (`fetchAgents`, the pattern better-paseo uses). Snapshots carry
   `labels["paseo.parent-agent-id"]` rather than a direct `parentAgentId` field.
2. `agent.open.before` (never throws — a throw fails the open): uses the open
   request's current `labels` as the authoritative parent link (with registry and
   bounded snapshot fallbacks). For spawned/background agents:
   - **opencode + companion-covered:** return the request unchanged. The
     companion (auto-installed, loaded at prompt time) suppresses capture
     in-process on the shared server: it asks this plugin's loopback verdict
     endpoint by OpenCode session id (mapping learned from snapshots at
     `create.after`), fakes `200 {}` for capture posts, strips memory-context
     blocks, and blanks `claude_mem_*` tool results for gated sessions.
   - **Otherwise (when `launchWrap` is supported):** return a launch **wrap**
     (transparent exec script) plus `env.CLAUDE_MEM_WORKER_URL` pointing at a
     discard listener the plugin runs on loopback. A supporting provider starts
     the wrapped session separately (verified with OpenCode, which gives it a
     dedicated server carrying the hook env), so the claude-mem client inside
     spawned agents posts to nowhere: not counted, and not memory-fed either.
     Providers without confirmed `launchWrap` support fail open unchanged.
   Roots open unwrapped, unchanged.
3. Fail-open everywhere: unknown classification → unchanged request (counts
   normally). Rollout was log-only first, then enabled (see Status).

## Install

Prerequisite: Paseo's global **Enable plugins** setting must be enabled.
Trust warning: Paseo plugins run unsandboxed with your user privileges; review
this repository before installing.

Install or upgrade a tagged release (replace `OWNER` with the GitHub repository
owner; the release workflow requires README to contain the actual
`github:<owner>/<repo>` before publishing a release):

```bash
paseo plugin install github:OWNER/claude-mem-paseo-spawn-filter --ref v0.1.0
paseo plugin update claude-mem-paseo-spawn-filter --ref v0.1.0
paseo plugin ls                     # claude-mem-paseo-spawn-filter should show running
paseo plugin logs claude-mem-paseo-spawn-filter
```

`--ref v0.1.0` pins the revision selected for the install or update. Plain
`paseo plugin update claude-mem-paseo-spawn-filter` follows the repository's
default HEAD and may propose unreleased code; pass `--ref` on each update to
stay on a tag. A pinned ref only selects the initial/update revision; it does
not prevent later updates from selecting another revision if you omit `--ref`.

Local development install from a checkout:

```bash
cd /path/to/claude-mem-paseo-spawn-filter
npm ci && npm run typecheck && npm test
paseo plugin install /path/to/claude-mem-paseo-spawn-filter
```

Installing this plugin also copies the companion into the OpenCode plugins
directory (`~/.config/opencode/plugins/claude-mem-paseo-spawn-filter.js`)
automatically. Tested on Paseo 0.21.3 / OpenCode 2.5.1, OpenCode servers loaded
the companion at their next prompt. Upstream does not promise restart-free
behavior; OpenCode docs note that unwatched local dependencies may need a
restart. There is nothing else to install. Per daemon machine: this workstation
now; CT 123's Paseo (`dev` user) when its agents get enrolled in claude-mem.
Rollback: `paseo plugin disable claude-mem-paseo-spawn-filter` (or `remove`);
opens then proceed unwrapped and cached companion verdicts expire. The
auto-installed companion file is deleted automatically only when cleanup finds
it still byte-identical to the shipped companion (or, if the plugin directory
could not resolve, carrying the companion's own id marker); a failed or
unmodified-check cleanup can leave it in place. Plugin data under
`~/.paseo/plugin-data/claude-mem-paseo-spawn-filter/` (`registry.json` and
`gate-token`) is NOT removed by cleanup; see
[`docs/maintenance.md`](docs/maintenance.md) for the retirement runbook.

## Status

Phase 1 spike done (log-only hooks verified live on Paseo 0.21.3).
Phase 2 implemented and verified live on the workstation
(Paseo 0.21.3, 2026-12-15), enabled (`GATE_MODE = "enabled"` in
`server/shared.ts`):

- Registry: persisted under
  `~/.paseo/plugin-data/claude-mem-paseo-spawn-filter/registry.json`; first-hook seed via
  the feature-detected internal `DaemonClient.fetchAgents` loaded 669 agents
  (416 with a parent, 3 background) and degraded cleanly when unavailable.
  `create.after`/`turn.*`/`close.after`/`archive.after` keep it current.
- Snapshot fallback: `paseo.agents.ref(agentId).refresh()` on a registry miss is
  bounded (500 ms) and cached; its keys were logged once and snapshots carry
  `labels["paseo.parent-agent-id"]` (no top-level `parentAgentId`). Note that
  `agent.open.before` requests also carry `labels` with the parent label for
  spawns; absent parent label is treated as root (fail-open, counted normally).
- Detach: `agent.open.before`'s current `labels` are authoritative, so a cleared
  parent label wins over a stale registry entry; the registry is also kept fresh
  from open/turn hooks and an `agent_update` subscription (logs
  `agent.detached`). Verified live: a spawned test child was detached, logged
  `agent.detached`, `paseo agent reload` classified it `root`/`keep`/`unchanged`,
  and its next turn recorded normally in CT 124. See "Detaching a spawned agent"
  for the limitation and the reload step users need to take.
- Log-only: a spawned test child logged
  `classification:"spawned", decision:"would-gate", action:"log-only"`; a
  CLI-launched root logged `classification:"root", decision:"keep",
  action:"unchanged"`; both opened and recorded an `sdk_sessions` row in CT 124.
- Enabled: a new spawned test child logged `action:"wrap+env"` with
  `wrapper.sh` and the loopback discard URL; its dedicated OpenCode server hit
  `127.0.0.1:37999` (`/api/health`, `/api/sessions/init`, `/api/context/inject`,
  `/api/sessions/observations`, `/api/sessions/summarize`) and left **no**
  `sdk_sessions` row in CT 124. A new root test agent and an interactive
  `opencode run` in the checkout each recorded a new row normally. The discard
  listener answers 200 `{}` to everything and streams nothing.
- Cleanup: all test agents were archived, their sessions deleted through the
  worker API, and the temporary test workspace archived.
- Rollout: enabled on the workstation. CT 123 was checked but not installed:
  its Paseo is 0.18.2 (plugin manifest requires >=0.21.3 <0.22.0) and `dev` is not yet
  enrolled in claude-mem. The CT 124 sidecar filter is unchanged and still
  covers OpenCode-internal Task children as a safety net.
- Rename and docs: renamed from `claude-mem-paseo-gate` to
  `claude-mem-paseo-spawn-filter` before any publication; registry data was
  carried over (677 agents loaded at startup), the plugin was reinstalled, and a
  spawned test agent re-verified the gating (wrap+env, discard hits including
  observations, no CT 124 row) before being archived. README and OVERVIEW.md now
  state explicitly that this is not a claude-mem integration, that it is
  unconditional (it does not follow the subagent skip settings), and that it is
  designed at the Paseo level with OpenCode as the only end-to-end tested
  provider; unknown/non-OpenCode providers fail open unchanged unless
  `launchWrap` support is confirmed.
- Phase 3 (companion, shipped): for OpenCode, the auto-installed companion
  suppresses capture in-process on the shared server (loopback verdicts by
  session id; agent→session mapping learned from snapshots at
  `create.after`, first attempt in tests; dedicated-server heartbeats
  excluded from coverage via their discard env var). Verified live
  2026-12-15: wrap fallback with zero CT 124 rows before companion load; a
  gated scratch session completed tool work with zero CT 124 rows, no
  memory-context block visible to the agent, and blanked `claude_mem_search`
  results, while unseeded sessions recorded normally. A
  wrapper-around-claude-mem alternative was also live-proven and
  deliberately not shipped (prototype in git history, commit `ead7dbd`).
- Hot reload: tested on Paseo 0.21.3 / OpenCode 2.5.1, plugin loading was lazy
  per prompt — a running OpenCode 2.5.1 server picked up added/replaced plugin
  files at the next prompt without restarting OpenCode or Paseo. Upstream does
  not promise restart-free behavior, and OpenCode docs note unwatched local
  dependencies may need a restart. Coverage keys on heartbeat *load* time; the
  wrap fallback covers gated opens until the first post-install prompt lands.
- Fail-open notifications: companion coverage failure and fail-open filtering
  failures send best-effort Paseo notifications through the host. The companion
  notification is attempted once per cwd and companion mtime per plugin process
  (Paseo may dedupe short-term); delivery is not guaranteed. Other fail-open
  alerts are rate-limited per reason and cwd (5 minutes).
