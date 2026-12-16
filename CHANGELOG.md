# Changelog

## 0.1.0

Initial tagged release.

- Paseo server plugin that gates sessions of agent-spawned and background
  agents, with an OpenCode companion for shared-server suppression and a
  launch-wrap/discard-listener fallback for other cases.
- Lean maintenance workflow and weekly upstream watcher tracking Paseo,
  OpenCode, and claude-mem via one rolling `upstream-watch` issue.
- Maintenance documentation, including a retirement runbook and copy-ready
  user-setup LLM prompts (no LLM runner or credentials are included).
- Small fail-open notification patch: rate-limited, non-blocking Paseo
  notifications for genuine fail-open filtering failures, and removal of the
  unverified memory-usage claim from the companion notification.
- Documentation corrections: provider support wording, notification delivery
  limits, tested versions, companion cleanup limits, and plugin-data
  retention.
- Bounded Paseo compatibility range: `>=0.21.3 <0.22.0`.
- Companion fix: strip `<claude-mem-context>` blocks from gated session user
  messages in the OpenCode `context` hook (including later plugin mutations),
  not only from system prompts, closing the semantic-recall leak.
