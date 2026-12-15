#!/bin/sh
# Launch wrap for gated (agent-spawned) sessions: Paseo starts the harness as
# [wrapper, ...command], e.g. wrapper opencode serve ... For OpenCode this forces a
# dedicated server per wrapped session, whose process env carries the hook's env
# (including the discard CLAUDE_MEM_WORKER_URL the gate sets). Phase 2 wires this up;
# for now it is a transparent exec.
exec "$@"
