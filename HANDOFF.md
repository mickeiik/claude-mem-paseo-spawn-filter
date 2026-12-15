# Handoff brief — claude-mem-paseo-spawn-filter

You are picking up an effort at the spike-complete stage. Read this file first,
then `README.md`, then implement phase 2 as scoped below. Do not change behaviour
on the user's machines beyond log-only installs until the verification steps pass.

## Goal (user-confirmed semantics)

Stop Paseo agents **spawned by another agent** from being counted by claude-mem.
Keep: agents the user launched themselves (Paseo UI roots) and interactive OpenCode
sessions. OpenCode-internal Task children (`explore`/`general` inside a session)
are handled separately by the CT 124 filter in the `pve-tools` repo — do not
duplicate that here (its prompt-prefix criterion also covers children inside gated
sessions transitively via dedicated-server env, which is fine).

## Context you need

- claude-mem worker lives in CT 124 on pve (repo `~/Work/pve-tools`, folder
  `claude-mem/`). Clients spool to `https://mem.gute-grouse.ts.net`. The OpenCode
  plugin (`~/.config/opencode/plugins/claude-mem.js` on each machine) captures
  sessions; it never sends agent provenance — that is the gap this plugin fills.
- Worked example of the target tree: lead agent *“Take GitHub issue #274 (Slim
  down the UI code)…”* (user-launched root — keep) spawned audit/builder/close
  agents (drop), which themselves may spawn Task children (CT filter's concern).

## Verified facts (spike, Paseo 0.21.3, 2026-12-15 — trust these, re-verify cheaply)

1. `agent.create.after`, `agent.turn.before/after`, `agent.close.after` payloads
   carry `agent.parentAgentId` — `null` for roots, spawner's id for spawns
   (confirmed: a child spawned from an agent session reported that session's id).
2. `agent.open.before` fires **before** `create.after` for a new agent, and its
   request has **no** `parentAgentId` field. First-open gating therefore needs a
   registry (create.after events + load-time seeding) and/or a snapshot read in
   the hook. Full agent snapshots carry `labels["paseo.parent-agent-id"]`.
3. Public `paseo.agents.list({subscribe:{}})` snapshots have **no** parent/label
   fields (131 agents checked, 0 with parent). Seeding historical parentage needs
   the internal DaemonClient (`fetchAgents` full objects, as better-paseo does via
   dynamically loaded `@getpaseo/client/internal/daemon-client` +
   `@getpaseo/server/daemon-control`, feature-detected) or per-agent snapshot reads.
4. OpenCode provider: `capabilities.appendSystemPrompt/tools/mcpServers = true`;
   `launchWrap` supported by every built-in provider; a wrapped OpenCode session
   gets a **dedicated server** started with the final hook env. This is the gating
   mechanism: wrap + `env.CLAUDE_MEM_WORKER_URL=<discard>` on spawned opens.
5. Hook failure semantics: a throw/timeout in `agent.open.before` **fails the
   open** — handlers must be sync-fast, never throw, never await writes to the
   agent being opened (deadlock warning in upstream hooks reference). Unknown
   classification ⇒ return request unchanged (fail-open = counts normally).
6. The spike plugin that produced these facts was log-only, since removed; its
   code is the starting `index.server.ts` in this repo (logging + seed probe).

## Phase 2 tasks

1. **Registry**: populate from `agent.create.after` events (persist in plugin
   data dir); seed at first hook via internal DaemonClient `fetchAgents`
   (feature-detect; degrade to events-only if unavailable). Log-only build first:
   classify every open, log `would-gate` decisions with parent/background/cwd.
2. **Snapshot fallback**: on registry miss in `agent.open.before`, resolve via
   `paseo.agents.ref(agentId)` snapshot/labels read — bounded and cached; still
   never throw. (Verify what the snapshot actually exposes; log its keys once.)
3. **Gate**: for spawned/background agents return
   `{...request, wrap: [abs(thisPluginDir + "/wrapper.sh")], env: {...request.env, CLAUDE_MEM_WORKER_URL: <discard-url>}}`
   where discard-url is a loopback listener *this plugin* runs (fixed port, e.g.
   127.0.0.1:37999, replies 200 `{}` to everything, streams nothing). Prefer the
   listener over a dead port so the captured plugin fails silently, no retries.
4. **Verify live** (install log-only → compare → enable):
   - Spawn a child agent from an agent session (Paseo MCP `create_agent`):
     expect gated (no new session row in CT 124's DB — check via
     `ssh root@pve pct exec 124 -- python3 -c …sdk_sessions…`, read-only queries ok).
   - Create a root agent via CLI/UI: expect recorded normally.
   - Interactive `opencode run` in a normal checkout: expect recorded normally.
   - Clean up test agents (archive) and their claude-mem sessions (worker API
     `DELETE /api/sessions/:platformSource/:contentSessionId` with the token from
     the client's `~/.claude-mem/settings.json`; note sessions still “active” in
     worker memory 409 until the worker restarts or the session idles out).
5. **Rollout**: enable gate on the workstation; only then repeat install on
   CT 123 (`dev` user, `ssh root@pve pct exec 123 -- sudo -u dev …` as appropriate
   for that box's conventions — check its Paseo install first). Update this
   README's Status section and the pve-tools cross-reference if the CT filter's
   role changes. The CT filter (`CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS` is inert
   for OpenCode; the sidecar in CT 124 is what drops Task children) stays until
   the gate is proven, then reassess.

## Constraints

- Log-only before any behaviour change; never break agent opens.
- No changes to the claude-mem worker, CT 124 sidecars, or `pve-tools` from this
  repo's work — coordinate via the user if the CT filter's retirement is proposed.
- Test agents are cheap and short-lived; always archive them and delete their
  claude-mem sessions afterwards. Never print tokens (the client settings file
  and CT 124 `.env` hold them; read values only inside scripts on their host).
- Plugin code runs unsandboxed on the daemon host — keep the surface minimal:
  no shelling out, no filesystem access beyond plugin data dir and the daemon
  client, loopback-only listener.
