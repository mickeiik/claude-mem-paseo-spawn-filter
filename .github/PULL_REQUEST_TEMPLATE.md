## Summary

<!-- What changed and why? -->

## Type / scope

- [ ] Bug fix
- [ ] Gate / companion behavior change
- [ ] Provider adapter change (OpenCode only; provider-specific code stays under `server/providers/`)
- [ ] Documentation / repository hygiene

## Provider and claude-mem support

- Supported provider: **OpenCode only**. Other Paseo providers are unsupported,
  intentionally untouched no-ops (no wrap/env rewriting or filtering).
- The Paseo plugin has **no settings of its own**: no settings document,
  settings screen/client entry, manifest settings, or custom config file. It
  follows claude-mem's OpenCode plugin settings
  (`CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS` and
  `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT`) from claude-mem's settings file/env.
- Enforcement is companion-only, fail-open with notification; there is no
  wrapper, launch-wrap, discard-listener, dedicated-server, or
  `CLAUDE_MEM_WORKER_URL` injection fallback.
- Flag behavior matches claude-mem: `skipObservations` suppresses capture,
  `skipContext` strips injected context from system prompts/user messages;
  memory tools stay enabled; roots/non-Paseo sessions are untouched.

## Compatibility and behavior notes

<!-- Call out any gate or companion behavior changes; otherwise note unchanged. -->

- [ ] Gate and companion behavior is unchanged, or the changes are described
      above.

## Verification

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `git diff --check`
- [ ] `npm pack --dry-run --json`
- [ ] Live-check completed or not needed (behavior changes require a disposable-environment live-check).

## Privacy

- [ ] No secrets, gate tokens, credentials, or private paths in commits, logs, or this PR.
