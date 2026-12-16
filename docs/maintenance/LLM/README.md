# Maintenance LLM prompts (user setup)

This repository does **not** include an LLM runner, credentials, or automation
that calls an LLM. The prompts below are copy-ready specs for you to configure
in your own agent runner. Keep runner secrets in your runner's secret store;
never commit credentials or tokens to the repository, issues, PRs, or comments.

## Agent files (runner setup and prompts)

Each agent folder contains its own runner setup requirements (`runner.md`) and
copy-ready prompt (`prompt.md`):

- **Triage:** [runner setup](triage/runner.md) · [Prompt 1 — Maintenance triage agent](triage/prompt.md)
- **Live-check:** [runner setup](live-check/runner.md) · [Prompt 2 — Live-verification agent](live-check/prompt.md)
- **Fix:** [runner setup](fix/runner.md) · [Prompt 3 — Upstream fix agent](fix/prompt.md)

You configure labels, schedules, concurrency groups, runner isolation, and
secrets in your own infrastructure.

## Shared issue contract

The watcher maintains one rolling GitHub issue titled `upstream-watch`. Read
its body marker and typecheck marker before acting:

```text
<!-- upstream-watch:<fingerprint> versions={"paseo":"...","opencode":"...","claudeMem":"..."} -->
<!-- upstream-watch-typecheck:<success|failure|not-run> -->
```

Maintain **one editable** comment on that issue (or on the tracker/PR if
directed below) marked `<!-- maintenance-status -->`. Create it once if absent
and update it in place; never post a new status comment on every run. Its
content may include `<!-- triage:<fingerprint> -->`,
`<!-- fix:<fingerprint> attempt:<n> -->`, and
`<!-- livecheck:<fingerprint> -->` markers; preserve markers that still apply
and do not duplicate work when the marker, labels, and attempt already match.

Labels: `needs-fix`, `needs-live-check`, `needs-human`.

Owner mention rule: mention `@<owner>` (`MAINTENANCE_OWNER`, falling back to the
repository owner) **only once per new fingerprint when escalating to
`needs-human`**. Never mention on routine updates, `no-action`, `fix`,
`live-check`, or a passing live check. Set the label and mention in the same
run only when required, and record the marker so re-runs are idempotent.

No agent may push the default branch/main, merge PRs, create/move tags, create
releases, modify workflows or secrets, or touch excluded internals. The human
owner keeps review, merge, and release gates.

## Concise setup checklist

- Create labels `needs-fix`, `needs-live-check`, `needs-human`.
- Configure the repository variable `MAINTENANCE_OWNER` (falls back to
  `GITHUB_REPOSITORY_OWNER`) for owner mentions.
- Enable GitHub Actions; keep top-level workflow permissions minimal. The
  watcher job needs `issues: write` + `contents: read`; the release job needs
  `contents: write`; agents need only their scoped branch/issue/PR permissions.
- Schedules: watcher Mondays 03:00 UTC (`0 3 * * 1`) via
  `.github/workflows/upstream-watch.yml`; CI and release live in
  `.github/workflows/ci.yml` and `.github/workflows/release.yml`; triage after
  the watcher (for example shortly after 03:00 UTC or on issue updates);
  live-check on `needs-live-check` label or poll; fix on `needs-fix` label.
- Set concurrency limits per fingerprint/PR and runner (one fix and one
  live-check per fingerprint at a time).
- Give live-check runners isolated temporary `PASEO_HOME`,
  `OPENCODE_CONFIG_DIR`, workspaces, and worker data; never production configs,
  homes, or data; supply disposable provider credentials only through runner
  secrets and redact all evidence.
- Keep `DRY_RUN=1 node scripts/upstream-watch.mjs` as a local validation check;
  verify the rolling issue marker matches the format above.
- Maintenance agents enforce the extension invariants in `docs/maintenance.md`:
  OpenCode only, companion-only enforcement, no Paseo settings/settings
  screen/client entry, follows claude-mem settings at runtime, no wrapper/launch
  wrap/discard fallback.
- Dependabot alerts and security updates are enabled in repository settings;
  `.github/dependabot.yml` handles weekly devDependency and GitHub Actions
  updates separately from the upstream watcher (manual owner merge, no
  auto-merge).
- Owner review/merge/release gate stays human: agents never merge, tag,
  release, or push main.
