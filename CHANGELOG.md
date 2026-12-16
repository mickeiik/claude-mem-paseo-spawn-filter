# Changelog

## 0.1.1

- Added weekly Dependabot updates for `npm` devDependencies and GitHub Actions
  (grouped minor/patch updates, up to 3 open PRs per ecosystem, no auto-merge),
  and enabled Dependabot alerts and security updates in repository settings.
- Updated dev tooling and CI actions: TypeScript `7.0.2`, `@types/node`
  `26.6.12`, `actions/checkout` v7, and `actions/setup-node` v7. Tooling/CI
  and dev-dependency changes only; no runtime plugin behavior change.

## 0.1.0

Initial tagged release.

- Paseo server plugin that gates sessions of agent-spawned and background
  agents, with an OpenCode companion for shared-server suppression and a
  launch-wrap/discard-listener fallback when companion coverage is not proven.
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
- Extracted OpenCode-specific behavior behind an internal provider adapter seam
  under `server/providers/` (OpenCode remains the only implemented and supported
  provider), made generic fail-open notification copy provider-neutral, and
  clarified that OpenCode is the only supported provider and the intended
  claude-mem configuration is `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true`.
- Repository hygiene: split workflows into focused `ci.yml`,
  `upstream-watch.yml`, and `release.yml` files, added CI whitespace and
  package dry-run checks, added PR/issue templates and an MIT `LICENSE`, and
  updated README install source paths to
  `github:mickeiik/claude-mem-paseo-spawn-filter`.
