# claude-mem-paseo-gate

A server-only [Paseo](https://paseo.sh) plugin that stops **Paseo agents spawned by
another agent** from being counted as independent memory sessions by
[claude-mem](https://github.com/thedotmack/claude-mem), while keeping agents the user
launched themselves and their interactive OpenCode sessions.

## Why

claude-mem captures every OpenCode session that reaches the worker (CT 124 on the
home server; see `claude-mem/` in the `pve-tools` repo). In a Paseo orchestrated
workflow that includes agents the orchestrator spawned (builders, workstreams,
reviewers, audit agents) — organisationally subagents, but technically top-level
Paseo sessions with their own memory records, duplicating and fragmenting what the
launching session already captures.

The OpenCode plugin cannot express this: it never sends agent provenance, and
OpenCode sessions carry no parent link for Paseo spawns. Paseo itself knows exactly
who spawned whom (`parentAgentId` on every lifecycle hook payload), so the gate
lives here, at the Paseo level, provider-agnostic.

## Semantics

- **Drop** (not counted, no observer cost): Paseo agents with `parentAgentId != null`,
  and `background` helper agents.
- **Keep**: user-launched Paseo agents (roots in the UI) and interactive OpenCode
  sessions outside Paseo.
- OpenCode-internal Task children (`explore`/`general` inside a session) are *not*
  this plugin's concern; the CT 124 filter (`pve-tools`, `claude-mem-filter`) drops
  those centrally for interactive sessions.

## How (phase 2 design, spike-verified plumbing)

1. The plugin maintains a registry `agentId → {parentAgentId, background}` from
   `agent.create.after` events, seeded at load via the internal daemon client
   (`fetchAgents`, the pattern better-paseo uses) since the public
   `agents.list()` snapshots carry no parent fields.
2. `agent.open.before` (sync registry lookup; never throws — a throw fails the
   open): for spawned/background agents, return a launch **wrap** (transparent
   exec script) plus `env.CLAUDE_MEM_WORKER_URL` pointing at a discard listener the
   plugin runs on loopback. OpenCode gives wrapped sessions a dedicated server, so
   the claude-mem plugin inside spawned agents posts to nowhere: not counted, and
   not memory-fed either. Roots open unwrapped on the shared server, unchanged.
3. Fail-open everywhere: unknown classification → unchanged request (counts
   normally). Rollout is log-only first, then enabled, per HANDOFF.md.

## Install

```bash
paseo plugin init --server-only /path/to/claude-mem-paseo-gate   # already scaffolded in this repo
cd /path/to/claude-mem-paseo-gate && npm install && npm run typecheck
paseo plugin install /path/to/claude-mem-paseo-gate
paseo plugin ls                     # claude-mem-paseo-gate should show running
paseo plugin logs claude-mem-paseo-gate
```

Per daemon machine: this workstation now; CT 123's Paseo (`dev` user) when its
agents get enrolled in claude-mem. Rollback: `paseo plugin disable claude-mem-paseo-gate`
(or `remove`); opens then proceed unwrapped.

## Status

Phase 1 spike done (log-only hooks verified live on Paseo 0.21.3 — see HANDOFF.md
for the evidence list). Phase 2 (registry + gating + tests) is the work described
in HANDOFF.md; nothing here affects capture until the gate is deliberately enabled.
