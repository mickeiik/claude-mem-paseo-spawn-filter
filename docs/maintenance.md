# Maintenance

This repository is maintained with a small deterministic upstream watcher,
focused CI/upstream-watch/release workflows, a manual live-check checklist, and
optional copy-ready agent prompts in
[`docs/maintenance/LLM/README.md`](maintenance/LLM/README.md). No LLM runner,
credentials, or automation that calls an LLM is included in the repository.

## Version matrix

| Component | Supported / recorded version | Verification status |
| --- | --- | --- |
| Plugin package | `0.2.3` | Released 2026-01-02 (`v0.2.3`). Fixes the host-daemon connection on Paseo 0.22+ by using the same-user `ownerEndpoint` Unix socket (`ws+unix`, no legacy credential) while retaining the older `listen` + local credential helper/file fallback; includes the 0.2.1 workspace/internal provenance and session-remap changes and removes the Paseo manifest upper bound. `npm run typecheck` (against `@getpaseo/plugin` `0.23.2`) and `npm test` (74 tests) pass; `npm pack --dry-run` passes. Live-verified 2026-01-02 (plugin source `d265e47`, released in `v0.2.3`) on Paseo `0.23.3` / OpenCode `2.7.0` / claude-mem `18.4.0`. |
| Paseo | `>=0.21.3` (from `paseo-plugin.json`) | Minimum verified baseline; no upper bound, so newer releases (including `0.22.4` and `0.23.3`) are not blocked at install time. Latest recorded live verification: `0.23.3` on 2026-01-02 (earlier: `0.21.3` on 2026-12-16 and 2026-12-15). Typecheck against `@getpaseo/plugin` `0.23.2` passed on 2026-12-30. |
| OpenCode | `2.7.0` | **Supported provider: OpenCode only (V2 plugin API).** Latest recorded live verification: `2.7.0` on 2026-01-02 (earlier: `2.5.1` on 2026-12-16); only provider live-tested end-to-end. All other Paseo providers are unsupported and intentionally untouched (opens pass through unchanged). |
| claude-mem | `18.4.0` | Settings-following contract: `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS` and `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT` are read from `~/.claude-mem/settings.json` (or `$CLAUDE_MEM_DATA_DIR/settings.json`) with claude-mem's defaults/precedence, both default `false`. Live-verified 2026-01-02 with claude-mem `18.4.0` plugin + worker in a disposable environment (four-combination matrix on spawned and background-workspace agents, semantic injection both `false` and `true`, runtime settings re-read/buffer flush, helper provenance, session remap, fail-open, disable/re-enable). Earlier `17.11.0` baseline live-verified 2026-12-16. |

## Design invariants

Keep these true in code, docs, tests, and maintenance prompts:

1. **Extension, not a separate integration.** The Paseo plugin extends the
   claude-mem OpenCode plugin by supplying Paseo provenance: it makes
   claude-mem's subagent skip settings apply to Paseo-spawned and background
   agents, which are top-level provider sessions.
2. **No Paseo settings.** The plugin has no settings document, settings screen,
   manifest settings, custom config file, or client entry. Do not add one. The
   only configuration is claude-mem's own settings.
3. **Follow claude-mem at runtime.** Read both
   `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS` and
   `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT` with claude-mem's resolution and
   precedence: `$CLAUDE_MEM_DATA_DIR/settings.json` else
   `~/.claude-mem/settings.json`; flat keys or legacy nested `env`; booleans or
   strings; trimmed case-insensitive `"true"`; defaults `false`; file then
   process-environment overrides. Re-read so settings edits apply without
   reloading the Paseo plugin. Do not hardcode an override.
4. **Supported provider: OpenCode only.** Other Paseo providers are a hard
   no-op: their opens pass through unchanged, with no provider companion,
   session-id mapping, launch wrap, or environment rewriting. There is no
   `wrapper.sh`, discard listener, dedicated-server fallback, or
   `CLAUDE_MEM_WORKER_URL` injection.
5. **Behavior parity with claude-mem.** `skipObservations` suppresses all
   capture (session init, user prompt, tool observations, summaries) for
   spawned/background sessions. `skipContext` strips injected
   `<claude-mem-context>` blocks from system prompts and user messages,
   including semantic recall. Both flags are independent. Do not disable
   claude-mem memory tools (`skipContext` does not do that upstream). When both
   are `false`, spawned/background sessions behave normally and the plugin does
   nothing. Roots and non-Paseo sessions are never affected.
6. **Companion-only enforcement, fail-open.** The OpenCode companion applies the
   verdict flags in-process. Coverage proof is scoped to the target location
   directory via companion heartbeats; a companion loaded elsewhere is not proof.
   If the companion is not loaded, opens still proceed unchanged (normal
   capture/context) and the user is notified; never reintroduce a hidden
   environment-redirection fallback.
7. **Positive provenance only.** Gate agents for a cleared parent label, agent
   background, a background workspace, or an internal-agent snapshot. Never
   infer gating from an agent title, prompt text, or an unknown session. Keep
   derived workspace/internal gating sticky across later raw background-false
   events, and remap changed session IDs while retaining a bounded alias set so
   verdicts remain stable across reloads.

The `requirements.paseo` range in `paseo-plugin.json` carries only a minimum
Paseo version and no upper bound, so upstream releases are not blocked at
install time. It is a manifest range, not a runtime guarantee. Paseo, OpenCode,
and claude-mem change quickly; treat the weekly watcher and live-check checklist
as drift detection, not proof of compatibility with the latest upstream
versions.

## Workflows and weekly upstream watcher

Three focused workflows under `.github/workflows/` run:

- **CI** (`.github/workflows/ci.yml`) on pull requests and branch pushes (not
  tags): `npm ci`, `npm run typecheck`, `npm test`, plus `git diff --check` and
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
SDK/hook API-contract validation, Paseo provenance hooks
(`parentAgentId`/`parent-agent-id`/`agent.open.before`/turn hooks), claude-mem
and OpenCode contract mentions, claude-mem subagent skip flags
(`CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS`, `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT`,
`CLAUDE_MEM_SKIP_AGENT_TYPES`), `CLAUDE_MEM_WORKER_URL`/`WORKER_PORT`/
`PASEO_GATE_URL`/`DATA_DIR`, `memory-context`, sessions API paths, context
inject, subagent context/observation skip wording, and memory injection.
Routine release notes do not match. The previous issue body marker/state is
compared so the same fingerprint and outcome do not ping the owner repeatedly.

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

## Recorded live-check evidence

**2026-01-02 — plugin source `d265e47` (released in `0.2.3`):** disposable
environment (temporary `PASEO_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
`CLAUDE_MEM_DATA_DIR`, workspaces; isolated network namespace with host port
forwarding disabled; no production config/data or secrets used) on Paseo
`0.23.3` / OpenCode `2.7.0` / claude-mem plugin+worker `18.4.0`, with a
deterministic local OpenAI-compatible mock provider for OpenCode agents and
claude-mem observer/summary requests (real Paseo, OpenCode, claude-mem
hooks/worker HTTP+DB, gate, and companion were exercised). All checks passed
(296 main-run assertions plus 17 in the separate companion-missing fail-open
run).

- **Correction found and fixed before tagging:** on Paseo 0.23.x the plugin
  failed to connect to the host daemon because
  `@getpaseo/server/daemon-control` no longer exports
  `readLocalCredentialForTarget`; `plugin.dir.unavailable`/`seed.unavailable`
  left the companion uninstalled and plugin metadata unseeded (fail-open). The
  host-daemon connection now uses the daemon's `ownerEndpoint` Unix socket
  (`ws+unix://...:/ws`, no credential) on Paseo 0.22+, retaining the legacy
  `listen` + credential helper/file fallback.
- **Install/status:** plugin running from the disposable checkout with
  `plugin.dir.resolved` and `companion.installed`; companion copied
  byte-identically to the disposable OpenCode plugins directory; `gate-token`
  existed only in disposable plugin-data (mode 600); no Paseo settings/UI,
  wrapper, dedicated-server fallback, or `CLAUDE_MEM_WORKER_URL` injection.
- **Roots:** helper-like root title (`Branch name generator`) remained a root;
  roots captured observations and received `<claude-mem-context>` in every flag
  combination and with semantic injection both `false` and `true`; root
  `claude_mem_search` (OpenCode 2.7 Code Mode `execute` → `tools.claude_mem_search`)
  returned the seeded observation.
- **Flag matrix (spawned + background-workspace agents, semantic `false` and
  `true`):** `false/false` capture + context (plugin no-op);
  `true/false` capture suppressed, context and memory tools present;
  `false/true` capture present, context stripped from system prompts and user
  messages (including semantic recall), memory tools present;
  `true/true` capture and context both absent, memory tools present. Background
  workspace provenance was classified/gated; roots still received recall in
  semantic-injection runs.
- **Runtime settings edit + buffer flush:** TT→FF edit without plugin/worker
  reload changed the next verdict/prompt and flushed the previously suppressed
  buffered capture to the worker (session row created; first prompt observed by
  the worker).
- **Helper provenance:** an internal non-persisted Paseo auto-name helper
  (`Branch name generator`) was detected by the deferred snapshot probe
  (`agent.internal`), gated, stripped of context, had no claude-mem session row,
  and was absent from the Paseo agents table. A spawned agent's provider session
  ID was swapped (simulated with an existing OpenCode session row in disposable
  DB state, daemon restart) and remapped; the old ID remained a bounded gated
  alias, both old/new verdicts mapped to the agent, and capture stayed
  suppressed.
- **Fail-open alongside coverage disable/re-enable:** modified user companion
  copy was preserved on disable (not removed); new sessions and a cached gated
  session after the 62 s TTL followed claude-mem normally with the gate down;
  disable stopped the plugin process and closed loopback `37999`; re-enable
  recreated a byte-identical companion, restarted the gate process, and restored
  filtering; a clean disable removed the byte-identical companion and logged
  `companion.removed`. A separate run from a companion-less checkout copy logged
  `companion.source_missing`, `companion-not-covered`, and sent the
  `companion-not-loading` coverage notification while spawned capture/context
  proceeded normally with no `gate.applied` path.
- Temp processes and directories were cleaned after evidence capture.

**2026-12-16 — plugin `0.2.0`:** disposable environment
(temporary `PASEO_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
`CLAUDE_MEM_DATA_DIR`, workspace; isolated network namespace with host port
forwarding disabled; no production config/data used) on Paseo `0.21.3` /
OpenCode `2.5.1` / claude-mem plugin+worker `17.11.0`, with a deterministic
local OpenAI-compatible mock provider for OpenCode agents and the claude-mem
observer (real Paseo, OpenCode, claude-mem hooks/worker HTTP+DB, gate, and
companion were exercised).

- Seed root observation stored; every root control captured normally and
  received seed memory context.
- Four-combination matrix on spawned sessions:
  - `false/false`: capture reached worker, context/seed memory present.
  - `true/false`: no capture reached worker, context/seed memory present, and
    `claude_mem_search` returned results (not blanked).
  - `false/true`: capture reached worker, no `<claude-mem-context>`/seed memory.
  - `true/true`: neither capture nor context reached the session.
  - `skipContext=true` cases repeated with `CLAUDE_MEM_SEMANTIC_INJECT=false`
    and `true`: context remained stripped and roots still received seed memory.
  - A background helper (`background:true`, created through the Paseo client)
    was classified gated; with `true/false` it had no capture row and retained
    context/seed memory and unblanked tool results.
- Runtime settings edit from `true/true` to `false/false` without plugin reload:
  next verdict reflected the new flags, the follow-up prompt received context,
  and the buffered first-turn capture flushed to worker (session row created).
- Companion heartbeat coverage matched the target workspace directory
  (`companion-covered`), with no false companion-loading notifications; disable
  removed the companion and closed loopback `37999`; enable restored both.
- Separate fail-open run from a plugin directory without companion source:
  `companion.source_missing` logged, spawned open returned unchanged
  (`companion-not-covered`), `companion-not-loading` notification sent, capture
  and context behaved normally, and no companion/wrapper/dedicated-server/
  `gate.applied` path existed.
- Temp processes and directories cleaned after evidence capture.

## Live-check checklist (Prompt 2)

Use this checklist for runtime verification. It matches
[Prompt 2](maintenance/LLM/live-check/prompt.md), indexed in
[`docs/maintenance/LLM/README.md`](maintenance/LLM/README.md).

1. **Disposable environment only.** Create fresh temporary directories for
   `PASEO_HOME`, `OPENCODE_CONFIG_DIR`, and the test workspace; use an isolated
   claude-mem data directory (`CLAUDE_MEM_DATA_DIR`) and disposable provider
   credentials. Never point at production `~/.paseo`, `~/.config/opencode`, real
   user workspaces, or production worker data. Configure behavior only through
   the isolated claude-mem `settings.json` (or its environment overrides); the
   Paseo plugin has no settings. OpenCode is the only supported provider for this
   checklist. A deterministic local OpenAI-compatible mock provider may supply
   model/observer responses in the disposable environment; record that clearly.
   Record paths and clean up processes and temp directories afterward.
2. **Install expected revision.** Install the expected plugin revision in the
   disposable environment (for example `paseo plugin install github:<repo> --ref <ref>`
   or a local checkout install). Confirm `paseo plugin ls --json` shows the
   plugin running at the expected revision, the companion was copied into the
   disposable OpenCode plugins directory, a `gate-token` exists only in the
   disposable plugin-data directory, and no Paseo plugin settings/UI exists.
   Confirm the plugin injects no `CLAUDE_MEM_WORKER_URL` environment and uses no
   wrapper/dedicated-server fallback.
3. **Root control.** Start a root OpenCode session (user-launched, not spawned
   by another agent) and confirm claude-mem records observations and injects
   context for it regardless of the two skip flags. A root title that resembles
   a helper name must still remain a root.
4. **Helper provenance cases.** In the disposable environment, verify:
   - an agent created in a background workspace is gated and produces no
     claude-mem session rows when capture suppression is enabled;
   - a Paseo internal/non-persisted helper agent (metadata generation) is not
     captured;
   - a spawned OpenCode agent whose provider session ID changes is remapped,
     remains gated, and old traffic still resolves through a bounded alias;
   - workspace lookup failure and delayed/missing snapshots fail open rather
     than hiding a user root.
5. **Flag matrix for spawned and background agents.** For each combination of
   `CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS` / `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT`
   in the isolated claude-mem settings, have Paseo spawn OpenCode agents,
   including a background helper:
   - `false` / `false`: spawned/background sessions behave normally — capture
     reaches the worker and context injection is allowed (Paseo plugin no-op).
   - `true` / `false`: spawned/background sessions send no session init, prompt,
     tool observations, or summaries to the worker, while memory context is
     still injected into system prompts and user messages. Memory tools work.
   - `false` / `true`: spawned/background capture reaches the worker, while no
     `<claude-mem-context>` block is injected into system prompts or user
     messages (including semantic recall). Memory tools still work.
   - `true` / `true`: neither capture nor context injection occurs for
     spawned/background sessions; memory tools still work.
6. **Semantic recall guard.** For the `skipContext=true` rows, repeat with
   `CLAUDE_MEM_SEMANTIC_INJECT` unset/false and then `true`; verify no recalled
   memory reaches spawned/background agents while a root control still receives
   recall. For `skipContext=false`, verify context/semantic recall is not stripped
   from spawned/background sessions.
7. **Runtime settings changes and coverage fail-open.** Edit the isolated
   claude-mem `settings.json` without reloading the Paseo plugin and verify the
   next verdict/prompt follows the new flags (including buffered suppressed
   capture flushing when `skipObservations` becomes `false`). Verify that if the
   companion is unavailable/unloaded, opens still succeed unchanged (normal
   capture/context) and the coverage notification is produced. Optionally check
   that a non-OpenCode provider open request is unchanged with no wrap/env.
8. **Cleanup / disable / re-enable.** Disable (and/or remove) the plugin in the
   disposable environment and verify:
   - new sessions follow claude-mem normally after cached verdicts expire;
   - the auto-installed companion is removed only when it is still
     byte-identical/marker-matching; record if a user-modified or unresolved
     copy is left behind and remove it manually;
   - no plugin process remains and loopback port `37999` is no longer listening;
   - re-enabling recreates the companion and restores flag-following filtering.
9. **Evidence and hygiene.** Record plugin, Paseo, OpenCode, and claude-mem
   versions/SHAs, exact commands, settings used, results, and log excerpts.
   Redact secrets, tokens (including the gate token), provider credentials, and
   private paths. Record `<!-- livecheck:<fingerprint> -->` with the result in
   the single status comment; remove/clean temp data and processes.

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
# capture active agent state. Do not copy gate-token or provider credentials.
```

If archiving `registry.json`, exclude `gate-token` entirely.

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

Delete plugin data, including `registry.json` and `gate-token`:

```bash
rm -rf "$PASEO_HOME/plugin-data/claude-mem-paseo-spawn-filter"
```

(`PASEO_HOME` defaults to `~/.paseo`.) Never retain or copy the `gate-token`.
Leave the shared `daemon.log` to Paseo's own rotation; do not delete or
truncate it manually.

If upgrading/removing from an older release that still used the removed
launch-wrap fallback, reload any still-wrapped agents **only in an idle window**
(reload interrupts a running turn) so their old discard environment is cleared:

```bash
paseo agent reload <agent-id>
```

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
   - ensure the CHANGELOG has a non-empty `## <VERSION>` section;
   - ensure `package.json` `version` matches `<VERSION>` and
     `paseo-plugin.json` still carries the intended supported Paseo range;
   - re-check the design invariants: OpenCode-only, companion-only enforcement,
     no Paseo settings/settings screen/client entry, follows claude-mem settings,
     no wrapper/launch-wrap/env fallback.
2. **Local verification.**

   ```bash
   npm ci
   npm run typecheck
   npm test
   git diff --check
   npm pack --dry-run --json
   DRY_RUN=1 node scripts/upstream-watch.mjs   # optional report dry-run
   ```

3. **Commit and tag.** Commit on the default branch, then create an annotated
   tag `v<VERSION>` matching `package.json` and push the branch and tag. The
   release workflow (`v*.*.*` tag push) validates:
   - tag matches semver `vX.Y.Z`;
   - tag version equals `package.json` version;
   - tag commit is on/ancestor of `origin/main` (`origin main` is fetched);
   - CHANGELOG has a heading/section for that version;
   - `README.md` contains the actual `github:${GITHUB_REPOSITORY}` and
     `--ref v${VERSION}` examples;
   - `npm ci`, `npm run typecheck`, and `npm test` pass.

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
