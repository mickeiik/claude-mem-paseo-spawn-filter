# Changelog

## 0.2.4

- Shorten plugin notification titles and bodies so they fit desktop
  notification toasts, and make fail-open notifications open the affected agent
  in Paseo when its id is known. Add notification copy/length, open-target, and
  rate-limit tests (77 tests total).
- Document notification meanings, rate limits, and where full details are
  logged.

## 0.2.3

- Fix the host-daemon connection on Paseo `0.22+`: resolve the same-user
  `ownerEndpoint` Unix socket and connect with `ws+unix` (no legacy
  credential), while retaining the older `listen` + local credential helper/file
  fallback. Paseo `0.23.x` no longer exports `readLocalCredentialForTarget`,
  which had left the plugin unable to seed/observe agents or install its
  companion (fail-open) on newer Paseo releases.
- Add host-daemon connection-resolution tests (74 tests total).
- Passed the 2026-01-02 disposable live-check on Paseo `0.23.3` / OpenCode
  `2.7.0` / claude-mem plugin+worker `18.4.0` with a deterministic local
  OpenAI-compatible mock provider: install/status, helper-like root control,
  four-combination flag matrix on spawned and background-workspace agents with
  semantic injection `false`/`true`, memory tools, runtime settings edit with
  buffered capture flush, internal/non-persisted helper provenance, session-id
  remap with bounded alias, companion-missing fail-open notification, modified
  companion preservation, and disable/re-enable cleanup.
- Update the version matrix, README, and overview with the recorded live-test
  evidence.

## 0.2.2

- Remove the Paseo manifest upper bound: `requirements.paseo` is now
  `>=0.21.3`, so Paseo `0.22+` (including `0.23`) no longer rejects the plugin
  at install/update time. The range is a minimum verified baseline, not an
  upper-bounded compatibility claim.
- Update the `@getpaseo/plugin` dev dependency to `0.23.2` and typecheck/test
  against it.
- Read the Paseo range from `paseo-plugin.json` in the upstream watcher instead
  of duplicating it.

## 0.2.1

- Gate agents in background workspaces using the workspace snapshot as
  positive provenance, and keep that derived gating across later raw
  background-false agent events.
- Detect Paseo internal/non-persisted helper agents with a bounded deferred
  snapshot probe and map their provider session so they are filtered like
  other background helpers. Titles, prompt text, and unknown sessions are
  never used for classification.
- Remap session IDs when an existing agent gets a new provider session, retain
  a bounded set of previous session aliases, and make verdict requests wait
  for pending initial mappings or remaps.
- Extend the registry with a backwards-compatible v2 format and add unit
  coverage for workspace background, internal helpers, session remapping,
  aliases, and pending mapping waits.
- Document the OpenCode V2-only target and add disposable live-check cases for
  background-workspace helpers, internal helpers, and session remapping.
  Disposable live-check for 0.2.1 is pending before tagging.

## 0.2.0

- Reframed the Paseo plugin as an extension of the claude-mem OpenCode plugin
  with no settings of its own. It now follows claude-mem's
  `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS` and
  `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT` settings from claude-mem's `settings.json`
  (or environment overrides), using claude-mem's defaults (`false`) and
  precedence, re-read at runtime.
- Capture suppression now follows `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS`
  independently of context stripping, which follows
  `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT`. Removed unconditional memory-tool result
  blanking to match claude-mem's `skipContext` behavior.
- Removed `wrapper.sh`, the launch-wrap/discard-env fallback, the discard sink,
  and generic other-provider fallback. Enforcement is companion-only and
  fail-open with notification; non-OpenCode Paseo providers are intentionally
  untouched no-ops.
- Updated maintenance invariants, live-check matrix, upstream watcher
  keywords/prompts/tests, templates, and CI/release checks so the
  extension-with-no-Paseo-settings goal stays enforced.
- Scoped companion coverage proof to the target directory via companion
  heartbeats and shared process-wide verdict/buffer state across OpenCode
  plugin instances, with listener-level settings re-read tests.
- Hardened review follow-ups: buffered capture replays the original worker
  request headers, heartbeat coverage tracks per-directory reference counts and
  load epochs, legacy unversioned fetch patches migrate on setup, the context
  hook force-refreshes runtime settings, unknown-classification notifications
  only fire when enforcement is active, and deleted companions are reinstalled
  during refresh-assisted recovery.
- Passed 2026-12-16 disposable live-check (Paseo 0.21.3 / OpenCode 2.5.1 /
  claude-mem plugin+worker 17.11.0; deterministic local OpenAI-compatible mock
  provider): four flag combinations, root controls, semantic injection on/off,
  runtime settings re-read + buffer flush, fail-open without companion, and
  disable/re-enable cleanup.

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
