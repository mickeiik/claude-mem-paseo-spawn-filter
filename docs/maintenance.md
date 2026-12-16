# Maintenance

This repository is maintained with a small deterministic upstream watcher,
focused CI/upstream-watch/release workflows, a manual live-check checklist, and
optional copy-ready agent prompts in
[`docs/maintenance/LLM/README.md`](maintenance/LLM/README.md). No LLM runner,
credentials, or automation that calls an LLM is included in the repository.

## Version matrix

| Component | Supported / recorded version | Verification status |
| --- | --- | --- |
| Plugin package | `0.1.1` | This tagged release. |
| Paseo | `>=0.21.3 <0.22.0` (from `paseo-plugin.json`) | Latest recorded live verification: `0.21.3` on 2026-12-15. Newer upstream releases are not claimed as live-tested. |
| OpenCode | `2.5.1` | **Supported provider: OpenCode only.** Latest recorded live verification: `2.5.1` on 2026-12-15; only provider live-tested end-to-end. All other Paseo providers are unsupported and not live-tested. |
| claude-mem | `17.11.0` baseline in the watcher | Intended/required configuration: `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true`. Semantic recall can append `<claude-mem-context>` blocks to user messages as well as system prompts; the companion strips context blocks from both. Live-verified 2026-12-16 with claude-mem `17.11.0` plugin and OpenCode `2.5.1`: gated sessions receive no recalled context while the root control does. |

**Scope and provider support:** **Supported provider: OpenCode only** (live-tested
with Paseo `0.21.3` / OpenCode `2.5.1` / claude-mem `17.11.0` plugin);
`server/providers/` is an internal seam, and only OpenCode is implemented and
registered now. The required claude-mem configuration is
`CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true`: Paseo-spawned agents are top-level
sessions, so claude-mem cannot classify them as native subagents and this plugin
supplies the missing Paseo-side enforcement—nothing broader. Using it without
that flag does not make sense. Once enabled, filtering is unconditional and does
not read or follow claude-mem subagent env flags. Other Paseo providers are
unsupported and not live-tested, with no support guarantee; their opens pass
through unchanged/fail open unless the internal generic
launchWrap+wrap/discard fallback happens to apply (Paseo reports `launchWrap`
support and the provider's claude-mem client honors `CLAUDE_MEM_WORKER_URL`).
That path is not provider support or a supported feature.

The `requirements.paseo` range in `paseo-plugin.json` is a manifest range, not a
runtime guarantee. Paseo, OpenCode, and claude-mem change quickly; treat the
weekly watcher and live-check checklist as drift detection, not proof of
compatibility with the latest upstream versions.

## Workflows and weekly upstream watcher

Three focused workflows under `.github/workflows/` run:

- **CI** (`.github/workflows/ci.yml`) on pull requests and branch pushes (not
  tags): `npm ci`, `npm run typecheck`, `npm test`, `sh -n wrapper.sh`,
  `test -x wrapper.sh`, plus `git diff --check` and
  `npm pack --dry-run --json`.
- **Upstream watch** (`.github/workflows/upstream-watch.yml`) on `schedule`
  (`0 3 * * 1`, Mondays 03:00 UTC) and `workflow_dispatch`. It runs `npm ci`,
  installs the latest `@getpaseo/plugin` with `--no-save --package-lock=false`,
  runs `npm run typecheck` non-blocking, and records that outcome. It then runs
  `node scripts/upstream-watch.mjs` with `GITHUB_TOKEN`, `GITHUB_REPOSITORY`,
  `GITHUB_REPOSITORY_OWNER`, `MAINTENANCE_OWNER` (`${{ vars.MAINTENANCE_OWNER }}`),
  `GITHUB_API_URL`, the latest typecheck outcome, and the workflow run URL.
- **Release** (`.github/workflows/release.yml`) on a pushed tag matching
  `v*.*.*`; see the release checklist below.

The watcher (`scripts/upstream-watch.mjs`) uses Node built-ins only, is
deterministic, and never calls an LLM. It fetches:

- **Paseo:** npm `@getpaseo/plugin` latest and latest release from
  `getpaseo/paseo`.
- **OpenCode:** npm `@opencode/plugin` latest and the latest core release/tag
  matching `/^v\d+\.\d+\.\d+$/` from `anomalyco/opencode`. It deliberately
  filters the releases feed instead of trusting the top entry, which can be a
  `process-daemon`/native/CLI release.
- **claude-mem:** npm `claude-mem` latest and latest release from
  `thedotmack/claude-mem`.

The report records version, `gitHead`/commit SHA when available, release URL,
release title, and a short release-note excerpt. Fetch or parse errors fail the
step; failures are never treated as unchanged/success. The watcher keeps no
baseline file in the repository, no external dead-man switch, and no
per-release issues. The weekly watcher handles Paseo, OpenCode, and claude-mem
upstream contracts; Dependabot is configured separately (see
[Dependency updates](#dependency-updates)) for weekly devDependency and GitHub
Actions updates.

### Rolling issue, marker, and owner mention

The watcher maintains **one** open GitHub issue titled `upstream-watch`
(searching open issues, creating if absent, otherwise patching its body). The
body includes the machine marker consumed by the prompts:

```text
<!-- upstream-watch:<fingerprint> versions={"paseo":"...","opencode":"...","claudeMem":"..."} -->
<!-- upstream-watch-typecheck:<success|failure|not-run> -->
```

The fingerprint is a stable hash of the sorted upstream versions plus commit
identity (`gitHead`/SHA), so identical upstream state is idempotent. The body
also contains a readable table (versions, commits, release links, notes
excerpts), the last checked timestamp, the workflow run URL, the latest Paseo
typecheck outcome, and a pointer to this prompt document. Routine updates edit
the issue body silently.

The watcher posts **one** comment mentioning
`@${MAINTENANCE_OWNER || GITHUB_REPOSITORY_OWNER}` only on a new state
transition (first issue, fingerprint change, or typecheck-outcome change) where
either:

1. the latest Paseo typecheck failed, or
2. a fetched release title/notes matches the conservative compatibility-contract
   keyword patterns defined in `scripts/upstream-watch.mjs`.

The patterns are coarse triage hints, not proof of a breaking change: they
cover `breaking change(s)`/`breaking:`, deprecation, plugin/provider/extension/
SDK/hook API-contract validation, `launchWrap`/`launch wrap`/`parentAgentId`/
`parent-agent-id`/`agent.open.before`, claude-mem/OpenCode contract mentions,
`CLAUDE_MEM_WORKER_URL`/`WORKER_PORT`/`PASEO_GATE_URL`, `memory-context`,
sessions API paths, context inject, and memory injection. Routine release notes
do not match. The previous issue body marker/state is compared so the same
fingerprint and outcome do not ping the owner repeatedly.

Owner mentions are made retry-safe across partial failures. The watcher writes
a pending-mention marker into the issue body before posting the comment, and the
comment carries a stable
`<!-- upstream-watch-mention:<fingerprint>-<typecheck-outcome> -->` marker. If
the comment POST fails, the next run retries from the pending marker. Before
posting, the watcher lists the issue comments and skips the POST when that
marker is already present, so a lost response or a failed final body-clear
cannot duplicate the mention; the pending marker is cleared from the body only
after the comment is confirmed present.

Use `DRY_RUN=1 node scripts/upstream-watch.mjs` (or pass `--dry-run`) to print
and validate the report, rolling issue body, and mention preview without any
GitHub issue API reads/writes. Dry-run still fetches upstream data and still
fails on fetch/parse errors.

**GitHub Actions schedule caveat:** GitHub automatically disables scheduled
workflows in public repositories after 60 days of repository inactivity. Keep
the repository active (or private), or check the Actions tab monthly and use
`workflow_dispatch` if needed.

### Dependency updates

Dependabot (`.github/dependabot.yml`) handles weekly `npm` devDependency and
GitHub Actions updates (Mondays 03:00 UTC), grouping minor/patch updates, with
at most 3 open pull requests per ecosystem and no auto-merge. Dependabot alerts
and security updates are enabled in repository settings. Dependency pull
requests go through CI and human review/merge; releases remain tag-driven.

## Live-check checklist (Prompt 2)

Use this checklist for runtime verification. It matches
[Prompt 2](maintenance/LLM/live-check/prompt.md), indexed in
[`docs/maintenance/LLM/README.md`](maintenance/LLM/README.md).

1. **Disposable environment only.** Create fresh temporary directories for
   `PASEO_HOME`, `OPENCODE_CONFIG_DIR`, and the test workspace; use an isolated
   claude-mem worker/data directory and disposable provider credentials. Never
   point at production `~/.paseo`, `~/.config/opencode`, real user workspaces,
   or production worker data. Set the isolated claude-mem environment with
   `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true` for the supported configuration (this
   plugin supplies the Paseo-side equivalent enforcement for top-level
   Paseo-spawned/background agents and does not read the flag at runtime).
   OpenCode is the only supported provider for this checklist. Record paths and
   clean up processes and temp directories afterward.
2. **Install expected revision.** Install the expected plugin revision in the
   disposable environment (for example `paseo plugin install github:<repo> --ref <ref>`
   or a local checkout install). Confirm `paseo plugin ls --json` shows the
   plugin running at the expected revision, `wrapper.sh` is executable, the
   companion was copied into the disposable OpenCode plugins directory, and a
   `gate-token` exists only in the disposable plugin-data directory.
3. **Root observation.** Start a root OpenCode session (user-launched, not
   spawned by another agent) and confirm claude-mem records an observation for
   it in the isolated worker.
4. **Spawned and background suppression.** Have Paseo spawn OpenCode agents,
   including a background helper agent, and confirm for the spawned/background
   sessions:
   - no claude-mem observations reach the worker;
   - no `<claude-mem-context>` block is injected into the agent's system
     prompt;
   - `claude_mem_search`, `claude_mem_timeline`, and `claude_mem_get_observations`
     tool results are blanked (`Memory tools are unavailable in this session.`).
5. **Semantic recall guard.** Run with the supported configuration
   `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true` in the disposable claude-mem
   environment: first with `CLAUDE_MEM_SEMANTIC_INJECT` unset/false, then repeat
   with `CLAUDE_MEM_SEMANTIC_INJECT=true`. This is the supported configuration
   because claude-mem cannot classify top-level Paseo-spawned sessions as native
   subagents, so its native skip behavior does not apply to them; the plugin
   supplies the Paseo-side equivalent enforcement. claude-mem `17.11.0` semantic
   recall can append `<claude-mem-context>` blocks to user messages as well as
   system prompts; the companion strips context blocks from both. Verify that no
   recalled memory reaches a spawned agent while semantic injection is enabled,
   against a root control session that still receives recall.
6. **Cleanup / disable / re-enable.** Disable (and/or remove) the plugin in the
   disposable environment and verify:
   - new sessions capture normally after cached verdicts expire;
   - the auto-installed companion is removed only when it is still
     byte-identical/marker-matching; record if a user-modified or unresolved
     copy is left behind and remove it manually;
   - no plugin process remains and loopback port `37999` is no longer listening;
   - re-enabling recreates the companion and restores filtering.
7. **Evidence and hygiene.** Record plugin, Paseo, OpenCode, and claude-mem
   versions/SHAs, exact commands, results, and log excerpts. Redact secrets,
   tokens (including the gate token), provider credentials, and private paths.
   Record `<!-- livecheck:<fingerprint> -->` with the result in the single
   status comment; remove/clean temp data and processes.

## Retirement / end-of-life runbook

This is a manual runbook only; the repository deliberately ships no removal
script. **Do not make the plugin's `cleanup()` delete plugin-data**: Paseo calls
`cleanup()` on reload, disable, and shutdown, so deleting data there would
destroy the registry and gate token during normal operation.

### Signals to retire

Consider retirement when either upstream provides the capability natively:

- Paseo adds native claude-mem integration or session provenance that lets
  claude-mem exclude spawned/background agents without this plugin.
- claude-mem adds Paseo/parent provenance support (for example honoring
  `parentAgentId`/background flags or an equivalent Paseo integration).

Manual search queries to run periodically (read-only):

```bash
gh search issues --repo getpaseo/paseo "claude-mem"
gh search prs --repo getpaseo/paseo "claude-mem"
gh search issues --repo thedotmack/claude-mem "paseo"
gh search prs --repo thedotmack/claude-mem "paseo"
gh search issues --repo thedotmack/claude-mem "parentAgentId"
```

Also review the `upstream-watch` issue history and release notes for those
upstreams.

### Step 1: snapshot before removal

Save evidence outside the repository (redact secrets; never copy `gate-token`):

```bash
mkdir -p "$SNAPSHOT_DIR"
paseo plugin ls --json > "$SNAPSHOT_DIR/plugin-ls.json"
# Also save the relevant Paseo/plugin config and logs (redact secrets), and
# capture wrapped/agent IDs from plugin logs (gate.applied entries) and active
# agent state. Do not copy gate-token or provider credentials.
```

Record which wrapped agents are still running and carrying the discard
`CLAUDE_MEM_WORKER_URL` environment (they will keep discarding until their
provider session is reopened/reloaded). If archiving `registry.json`, exclude
`gate-token` entirely.

### Step 2: disable and verify

```bash
paseo plugin disable claude-mem-paseo-spawn-filter
```

Verify:

- loopback port `37999` is no longer listening (for example
  `ss -ltn 'sport = :37999'`); no plugin process remains;
- the companion was removed from the OpenCode plugins directory. Cleanup only
  deletes it when byte-identical to the shipped companion or carrying its own
  id marker; a failed or unmodified-check cleanup can leave it. If you or
  another tool modified the companion, review and remove it manually;
- OpenCode unloads the companion (cached verdicts expire; unknown verdicts
  expire sooner). Restart OpenCode servers in the maintenance window if you
  need immediate unload.

Soak for **24 hours** and confirm spawned/root capture behaves as expected and
no host issues appear.

### Step 3: remove plugin and plugin-data

```bash
paseo plugin remove claude-mem-paseo-spawn-filter
```

Verify the plugin is gone from Paseo configuration, managed source/install
directory, and `paseo plugin ls --json`; the companion is gone (unless you
still need to remove a user-modified copy manually), and no plugin process/port
remains.

Reload any still-wrapped agents **only in an idle window** (reload interrupts a
running turn):

```bash
paseo agent reload <agent-id>
```

Delete plugin data, including `registry.json` and `gate-token`:

```bash
rm -rf "$PASEO_HOME/plugin-data/claude-mem-paseo-spawn-filter"
```

(`PASEO_HOME` defaults to `~/.paseo`.) Never retain or copy the `gate-token`.
Leave the shared `daemon.log` to Paseo's own rotation; do not delete or
truncate it manually.

### Step 4: announce and archive

Publish a retirement notice (for example in the README and a repository issue)
**before** archiving the repository. Repository deletion is a separate owner
gate and requires explicit owner approval. Handle any user-modified companion
files manually as noted above.

## Release checklist and commands

1. **Pre-release corrections.** Before tagging:
   - ensure the README Install section contains the actual
     `github:${GITHUB_REPOSITORY}` source
     (`github:mickeiik/claude-mem-paseo-spawn-filter` in this repository) and a
     `--ref v<VERSION>` example. The release workflow validates both literal
     strings in `README.md` and fails before creating a release if either is
     missing or the ref does not match;
   - update the version matrix in this document (and the top-level docs where
     relevant) only with recorded evidence;
   - ensure `CHANGELOG.md` has a non-empty `## <VERSION>` section;
   - ensure `package.json` `version` matches `<VERSION>` and
     `paseo-plugin.json` still carries the intended supported Paseo range.
2. **Local verification.**

   ```bash
   npm ci
   npm run typecheck
   npm test
   sh -n wrapper.sh
   test -x wrapper.sh
   git diff --check
   DRY_RUN=1 node scripts/upstream-watch.mjs   # optional report dry-run
   ```

3. **Commit and tag.** Commit on the default branch, then create an annotated
   tag `v<VERSION>` matching `package.json` and push the branch and tag. The
   release workflow (`v*.*.*` tag push) validates:
   - tag matches semver `vX.Y.Z`;
   - tag version equals `package.json` version;
   - tag commit is on/ancestor of `origin/main` (`origin main` is fetched);
   - `CHANGELOG.md` has a heading/section for that version;
   - `README.md` contains the actual `github:${GITHUB_REPOSITORY}` and
     `--ref v${VERSION}` examples;
   - `npm ci`, `npm run typecheck`, `npm test`, `sh -n wrapper.sh`, and
     `test -x wrapper.sh` pass.

   Only after all validation passes does the workflow extract the curated
   CHANGELOG section and create the GitHub Release with `gh release create`
   using `GITHUB_TOKEN`. Any failed check fails before release creation. The
   workflow never creates/moves tags, never publishes to npm or another
   registry, and runs no Paseo install smoke test.

4. **Tag policy (immutable-ish).** Never move or overwrite a published tag. If
   the workflow fails after the tag was pushed but **before** a release was
   published, delete the unpublished failed tag, fix the issue, and retry with
   a new tag/commit; do not move a tag that already has a published release.
5. **Install/update after release.** Users install or update with the pinned
   tag:

   ```bash
   paseo plugin install github:mickeiik/claude-mem-paseo-spawn-filter --ref v<VERSION>
   paseo plugin update claude-mem-paseo-spawn-filter --ref v<VERSION>
   ```

   There is no npm/registry publication; `package.json` is private and installs
   come from the Git tag. Plain `paseo plugin update` follows default HEAD and
   may propose unreleased code, so keep using `--ref`.
