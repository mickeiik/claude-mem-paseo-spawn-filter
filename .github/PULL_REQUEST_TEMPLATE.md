## Summary

<!-- What changed and why? -->

## Type / scope

- [ ] Bug fix
- [ ] Gate / companion / wrapper behavior change
- [ ] Provider adapter change (provider-specific code stays under `server/providers/`)
- [ ] Documentation / repository hygiene

## Provider and claude-mem support

- Supported provider: **OpenCode only**. Do not imply other providers are supported; they are unsupported/not live-tested and only have the internal generic fail-open fallback.
- Supported claude-mem configuration: `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true` (the plugin supplies Paseo-side equivalent enforcement and does not read the flag at runtime).

## Compatibility and behavior notes

<!-- Call out any gate, companion, or wrapper behavior changes; otherwise note unchanged. -->

- [ ] Gate, companion, and wrapper behavior is unchanged, or the changes are described above.

## Verification

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `sh -n wrapper.sh`
- [ ] `test -x wrapper.sh`
- [ ] `git diff --check`
- [ ] `npm pack --dry-run --json`
- [ ] Live-check completed or not needed (behavior changes require a disposable-environment live-check).

## Privacy

- [ ] No secrets, gate tokens, credentials, or private paths in commits, logs, or this PR.
