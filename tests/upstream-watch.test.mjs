import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildIssueBody,
  buildOwnerComment,
  collectKeywordMatches,
  computeFingerprint,
  excerpt,
  findContractKeywordMatches,
  formatMarker,
  formatMentionMarker,
  formatPendingMentionMarker,
  hasPostedMentionComment,
  mentionTransitionKey,
  normalizeRelease,
  normalizeTypecheckOutcome,
  parseCliArgs,
  parseIssueMarker,
  parsePendingMention,
  selectLatestOpenCodeRelease,
  shouldMentionOwner,
  stripPendingMentionMarkers,
  validateLiveEnv,
  versionsFromReport,
} from "../scripts/upstream-watch.mjs";

function makeReport(overrides = {}) {
  const paseoVersion = overrides.paseoVersion ?? "0.21.5";
  const opencodeVersion = overrides.opencodeVersion ?? "2.5.1";
  const claudeMemVersion = overrides.claudeMemVersion ?? "17.11.0";
  return {
    paseo: {
      version: paseoVersion,
      gitHead: overrides.paseoGitHead ?? "a".repeat(40),
      npm: { name: "@getpaseo/plugin", version: paseoVersion, gitHead: overrides.paseoGitHead ?? "a".repeat(40) },
      release: {
        tag: `v${paseoVersion}`,
        title: `Paseo v${paseoVersion}`,
        url: `https://github.com/getpaseo/paseo/releases/tag/v${paseoVersion}`,
        sha: "b".repeat(40),
        excerpt: "Routine release notes.",
      },
    },
    opencode: {
      version: opencodeVersion,
      gitHead: overrides.opencodeGitHead ?? "c".repeat(40),
      npm: { name: "@opencode/plugin", version: opencodeVersion, gitHead: null },
      release: {
        tag: `v${opencodeVersion}`,
        title: `v${opencodeVersion}`,
        url: `https://github.com/anomalyco/opencode/releases/tag/v${opencodeVersion}`,
        sha: overrides.opencodeGitHead ?? "c".repeat(40),
        excerpt: "Routine core notes.",
      },
    },
    claudeMem: {
      version: claudeMemVersion,
      gitHead: overrides.claudeMemGitHead ?? "d".repeat(40),
      npm: { name: "claude-mem", version: claudeMemVersion, gitHead: overrides.claudeMemGitHead ?? "d".repeat(40) },
      release: {
        tag: `v${claudeMemVersion}`,
        title: `v${claudeMemVersion}`,
        url: `https://github.com/thedotmack/claude-mem/releases/tag/v${claudeMemVersion}`,
        sha: "e".repeat(40),
        excerpt: "Routine memory notes.",
      },
    },
  };
}

describe("upstream-watch pure helpers", () => {
  test("normalizeTypecheckOutcome maps success/failure/unknown", () => {
    assert.equal(normalizeTypecheckOutcome("success"), "success");
    assert.equal(normalizeTypecheckOutcome("passed"), "success");
    assert.equal(normalizeTypecheckOutcome("failure"), "failure");
    assert.equal(normalizeTypecheckOutcome("failed"), "failure");
    assert.equal(normalizeTypecheckOutcome(undefined), "not-run");
    assert.equal(normalizeTypecheckOutcome("weird"), "not-run");
  });

  test("excerpt collapses whitespace and truncates deterministically", () => {
    assert.equal(excerpt("  hello\n\n  world\t "), "hello world");
    const long = excerpt("x".repeat(30), 10);
    assert.equal(long.length, 10);
    assert.ok(long.endsWith("…"));
  });

  test("computeFingerprint is stable across key order and changes with version/gitHead", () => {
    const report = makeReport();
    const reordered = {
      claudeMem: report.claudeMem,
      paseo: report.paseo,
      opencode: report.opencode,
    };
    const fp = computeFingerprint(report);
    assert.match(fp, /^[0-9a-f]{16}$/);
    assert.equal(computeFingerprint(reordered), fp);
    assert.notEqual(computeFingerprint(makeReport({ paseoVersion: "0.21.6" })), fp);
    assert.notEqual(computeFingerprint(makeReport({ paseoGitHead: "f".repeat(40) })), fp);
    assert.notEqual(computeFingerprint(makeReport({ opencodeVersion: "2.5.2" })), fp);
    assert.notEqual(computeFingerprint(makeReport({ claudeMemVersion: "17.12.0" })), fp);
  });

  test("computeFingerprint falls back to release sha when gitHead is absent", () => {
    const report = makeReport({ opencodeGitHead: "1".repeat(40) });
    delete report.opencode.gitHead;
    report.opencode.npm.gitHead = null;
    assert.equal(computeFingerprint(report), computeFingerprint(makeReport({ opencodeGitHead: "1".repeat(40) })));
  });

  test("versionsFromReport returns the three marker versions", () => {
    assert.deepEqual(versionsFromReport(makeReport()), {
      paseo: "0.21.5",
      opencode: "2.5.1",
      claudeMem: "17.11.0",
    });
  });

  test("formatMarker / parseIssueMarker round-trip and reject malformed markers", () => {
    const versions = { paseo: "0.21.5", opencode: "2.5.1", claudeMem: "17.11.0" };
    const marker = formatMarker("0123456789abcdef", versions);
    assert.equal(
      marker,
      '<!-- upstream-watch:0123456789abcdef versions={"paseo":"0.21.5","opencode":"2.5.1","claudeMem":"17.11.0"} -->',
    );
    const parsed = parseIssueMarker(
      `${marker}\n<!-- upstream-watch-typecheck:failure -->\nreadable body`,
    );
    assert.deepEqual(parsed, {
      fingerprint: "0123456789abcdef",
      versions,
      typecheckOutcome: "failure",
    });
    assert.equal(parseIssueMarker("no marker here"), null);
    assert.equal(
      parseIssueMarker('<!-- upstream-watch:0123456789abcdef versions={bad json} -->'),
      null,
    );
    assert.equal(parseIssueMarker(marker)?.typecheckOutcome, null);
  });

  test("findContractKeywordMatches catches conservative compatibility keywords only", () => {
    assert.deepEqual(findContractKeywordMatches("This release has breaking changes"), ["breaking"]);
    assert.ok(findContractKeywordMatches("Deprecated the old hook API").includes("deprecation"));
    assert.ok(findContractKeywordMatches("Added plugin manifest validation").includes("plugin-contract"));
    assert.ok(
      findContractKeywordMatches("Uses parentAgentId for provenance").includes("provenance-contract"),
    );
    assert.deepEqual(findContractKeywordMatches("Supports launchWrap for providers"), []);
    assert.ok(
      findContractKeywordMatches("claude-mem worker URL changed").includes("claude-mem-contract"),
    );
    assert.ok(
      findContractKeywordMatches("opencode plugin hook lifecycle update").includes(
        "opencode-contract",
      ),
    );
    assert.ok(
      findContractKeywordMatches("Changed CLAUDE_MEM_WORKER_URL handling").includes(
        "capture-contract",
      ),
    );
    assert.ok(
      findContractKeywordMatches("OpenCode now honors CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS").includes(
        "capture-contract",
      ),
    );
    assert.ok(
      findContractKeywordMatches("Renamed CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT and subagent context settings").includes(
        "capture-contract",
      ),
    );

    for (const routine of [
      "Fixed a crash in the settings dialog",
      "Improved startup speed and reduced memory usage",
      "Added a new button to the toolbar",
      "Fixed workers that would not start on Windows",
      "Stopping the daemon and breaking transcript persistence",
      "Updated dependencies and polish",
    ]) {
      assert.deepEqual(findContractKeywordMatches(routine), [], routine);
    }
  });

  test("collectKeywordMatches reports upstream, tag, and matched keyword names", () => {
    const matches = collectKeywordMatches([
      {
        upstream: "paseo",
        release: { tag: "v0.22.0", title: "v0.22.0", body: "Breaking: plugin API changes." },
      },
      {
        upstream: "opencode",
        release: { tag: "v2.5.1", title: "v2.5.1", body: "Faster tabs." },
      },
    ]);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].upstream, "paseo");
    assert.equal(matches[0].tag, "v0.22.0");
    assert.deepEqual(matches[0].keywords, ["breaking", "plugin-contract"]);
  });

  test("selectLatestOpenCodeRelease filters non-semver feed entries", () => {
    const releases = [
      { tag_name: "process-daemon-v0.6.1", draft: false, prerelease: false },
      { tag_name: "cli-rs-v0.1.0-preview.6", draft: false, prerelease: true },
      { tag_name: "v2.5.1", draft: false, prerelease: false, name: "v2.5.1" },
      { tag_name: "v2.5.0", draft: false, prerelease: false },
    ];
    assert.equal(selectLatestOpenCodeRelease(releases)?.tag_name, "v2.5.1");
    assert.equal(selectLatestOpenCodeRelease([{ tag_name: "process-daemon-v0.6.1" }]), null);
    assert.equal(
      selectLatestOpenCodeRelease([{ tag_name: "v2.6.0", draft: true }]),
      null,
    );
    assert.throws(() => selectLatestOpenCodeRelease({}), /expected an array/);
  });

  test("normalizeRelease validates tag/url and fills fallback title/url", () => {
    const release = normalizeRelease(
      {
        tag_name: "v1.2.3",
        name: "",
        html_url: "https://example.test/releases/v1.2.3",
        body: "notes",
        target_commitish: "main",
      },
      "Example",
    );
    assert.equal(release.tag, "v1.2.3");
    assert.equal(release.title, "v1.2.3");
    assert.equal(release.url, "https://example.test/releases/v1.2.3");
    assert.equal(release.body, "notes");
    const fallback = normalizeRelease(
      { tag_name: "v1.2.3", name: "Release 1.2.3" },
      "Example",
      "https://example.test/releases/tag/v1.2.3",
    );
    assert.equal(fallback.url, "https://example.test/releases/tag/v1.2.3");
    assert.equal(fallback.title, "Release 1.2.3");
    assert.throws(() => normalizeRelease({}, "Example"), /tag_name/);
    assert.throws(() => normalizeRelease({ tag_name: "v1.2.3" }, "Example"), /URL missing/);
  });

  test("buildIssueBody includes marker, table, timestamp, typecheck, and docs pointer", () => {
    const report = makeReport();
    report.paseo.release.excerpt = "Pipe | inside notes";
    const fingerprint = computeFingerprint(report);
    const body = buildIssueBody({
      report,
      fingerprint,
      typecheckOutcome: "failure",
      keywordMatches: [
        { upstream: "paseo", tag: "v0.21.5", title: "Paseo v0.21.5", keywords: ["breaking"] },
      ],
      checkedAt: "2026-12-16T00:00:00.000Z",
      repository: "OWNER/claude-mem-paseo-spawn-filter",
      workflowRunUrl: "https://github.com/OWNER/claude-mem-paseo-spawn-filter/actions/runs/1",
    });
    assert.ok(body.includes(formatMarker(fingerprint, versionsFromReport(report))));
    assert.ok(body.includes("<!-- upstream-watch-typecheck:failure -->"));
    assert.ok(body.includes("_Last checked: 2026-12-16T00:00:00.000Z_"));
    assert.ok(
      body.includes(
        "_Workflow run: https://github.com/OWNER/claude-mem-paseo-spawn-filter/actions/runs/1_",
      ),
    );
    assert.ok(body.includes("Latest Paseo typecheck outcome: `failure`"));
    assert.ok(body.includes("| Paseo |"));
    assert.ok(body.includes("https://github.com/getpaseo/paseo/releases/tag/v0.21.5"));
    assert.ok(body.includes("https://github.com/anomalyco/opencode/releases/tag/v2.5.1"));
    assert.ok(body.includes("https://github.com/thedotmack/claude-mem/releases/tag/v17.11.0"));
    assert.ok(body.includes("Pipe \\| inside notes"));
    assert.ok(body.includes("docs/maintenance/LLM/README.md"));
    assert.ok(
      body.includes(
        "[docs/maintenance/LLM/README.md](https://github.com/OWNER/claude-mem-paseo-spawn-filter/blob/main/docs/maintenance/LLM/README.md)",
      ),
    );
    assert.ok(body.includes("Compatibility-contract keyword matches:"));
    assert.ok(body.includes("**Paseo** `v0.21.5`: breaking"));
    assert.ok(body.includes("Supported Paseo range in `paseo-plugin.json`: `>=0.21.3`"));
    assert.ok(!body.includes("<0.22.0"));

    const quietBody = buildIssueBody({
      report,
      fingerprint,
      typecheckOutcome: "success",
      keywordMatches: [],
      checkedAt: "2026-12-16T00:00:00.000Z",
    });
    assert.ok(quietBody.includes("Compatibility-contract keyword matches: none"));
    assert.ok(quietBody.includes("Latest Paseo typecheck outcome: `success`"));
    assert.ok(quietBody.includes("(docs/maintenance/LLM/README.md)"));
  });

  test("shouldMentionOwner fires once per new state transition with a trigger", () => {
    const fingerprint = "0123456789abcdef";
    const keywordMatches = [{ upstream: "paseo", tag: "v0.22.0", title: "v0.22.0", keywords: ["breaking"] }];

    assert.deepEqual(
      shouldMentionOwner({ previous: null, fingerprint, typecheckOutcome: "success", keywordMatches: [] }),
      { mention: false, newState: true, reasons: [] },
    );
    assert.equal(
      shouldMentionOwner({ previous: null, fingerprint, typecheckOutcome: "failure", keywordMatches: [] })
        .mention,
      true,
    );
    assert.equal(
      shouldMentionOwner({ previous: null, fingerprint, typecheckOutcome: "success", keywordMatches })
        .mention,
      true,
    );

    const prev = { fingerprint, typecheckOutcome: "failure" };
    assert.deepEqual(
      shouldMentionOwner({ previous: prev, fingerprint, typecheckOutcome: "failure", keywordMatches: [] }),
      { mention: false, newState: false, reasons: [] },
    );

    const recovered = shouldMentionOwner({
      previous: prev,
      fingerprint,
      typecheckOutcome: "success",
      keywordMatches: [],
    });
    assert.equal(recovered.newState, true);
    assert.equal(recovered.mention, false);

    const newFp = shouldMentionOwner({
      previous: { fingerprint: "fedcba9876543210", typecheckOutcome: "success" },
      fingerprint,
      typecheckOutcome: "failure",
      keywordMatches: [],
    });
    assert.equal(newFp.mention, true);
    assert.deepEqual(newFp.reasons, ["latest Paseo typecheck failed"]);

    const sameStateKeyword = shouldMentionOwner({
      previous: { fingerprint, typecheckOutcome: "success" },
      fingerprint,
      typecheckOutcome: "success",
      keywordMatches,
    });
    assert.equal(sameStateKeyword.mention, false);
  });

  test("buildOwnerComment mentions owner once with reasons and keyword details", () => {
    const comment = buildOwnerComment({
      owner: "@maintainer",
      fingerprint: "0123456789abcdef",
      versions: { paseo: "0.21.5", opencode: "2.5.1", claudeMem: "17.11.0" },
      typecheckOutcome: "failure",
      keywordMatches: [
        { upstream: "claudeMem", tag: "v17.12.0", title: "v17.12.0", keywords: ["capture-contract"] },
      ],
      reasons: ["latest Paseo typecheck failed", "release notes matched compatibility-contract keywords"],
    });
    assert.ok(comment.startsWith("@maintainer "));
    assert.equal(comment.match(/@maintainer/g)?.length, 1);
    assert.ok(comment.includes("0123456789abcdef"));
    assert.ok(comment.includes("latest Paseo typecheck failed"));
    assert.ok(comment.includes("**claude-mem** v17.12.0 (`v17.12.0`): capture-contract"));
    assert.ok(comment.includes("docs/maintenance/LLM/README.md"));
    assert.ok(comment.includes("<!-- upstream-watch-mention:0123456789abcdef-failure -->"));
  });

  test("mention transition keys and markers are stable and validated", () => {
    const key = mentionTransitionKey("0123456789abcdef", "failure");
    assert.equal(key, "0123456789abcdef-failure");
    assert.equal(
      mentionTransitionKey("0123456789abcdef", "failed"),
      key,
      "outcome is normalized",
    );
    assert.equal(
      formatMentionMarker(key),
      "<!-- upstream-watch-mention:0123456789abcdef-failure -->",
    );
    assert.notEqual(mentionTransitionKey("0123456789abcdef", "success"), key);
    assert.notEqual(mentionTransitionKey("fedcba9876543210", "failure"), key);
    assert.throws(() => mentionTransitionKey("not-hex", "failure"), /lowercase hex/);
    assert.throws(() => formatMentionMarker("bad-key"), /mentionKey/);
  });

  test("pending mention marker round-trips and strips cleanly", () => {
    const report = makeReport();
    const fingerprint = computeFingerprint(report);
    const key = mentionTransitionKey(fingerprint, "success");
    const commentBody = buildOwnerComment({
      owner: "maintainer",
      fingerprint,
      versions: versionsFromReport(report),
      typecheckOutcome: "success",
      keywordMatches: [],
      reasons: [],
    });
    const pending = { mentionKey: key, commentBody };
    const body = buildIssueBody({
      report,
      fingerprint,
      typecheckOutcome: "success",
      keywordMatches: [],
      checkedAt: "2026-12-16T00:00:00.000Z",
      pendingMention: pending,
    });
    assert.ok(body.includes(formatPendingMentionMarker(key, commentBody)));
    assert.deepEqual(parsePendingMention(body), pending);
    assert.ok(parsePendingMention(body).commentBody.includes(formatMentionMarker(key)));
    assert.equal((body.match(/upstream-watch-pending-mention/g) ?? []).length, 1);

    const parsedIssue = parseIssueMarker(body);
    assert.equal(parsedIssue.fingerprint, fingerprint);
    assert.equal(parsedIssue.typecheckOutcome, "success");

    const stripped = stripPendingMentionMarkers(body);
    assert.equal(parsePendingMention(stripped), null);
    assert.equal(parseIssueMarker(stripped)?.fingerprint, fingerprint);
    assert.ok(stripped.includes("| Paseo |"));
    assert.ok(!stripped.includes("upstream-watch-pending-mention"));
    assert.equal(stripPendingMentionMarkers(stripped), stripped);

    assert.equal(parsePendingMention(undefined), null);
    assert.equal(parsePendingMention("no pending marker"), null);
    assert.equal(parsePendingMention("<!-- upstream-watch-pending-mention:bad body=x -->"), null);
  });

  test("hasPostedMentionComment dedupes by stable marker across comment lists", () => {
    const report = makeReport();
    const fingerprint = computeFingerprint(report);
    const key = mentionTransitionKey(fingerprint, "failure");
    const commentBody = buildOwnerComment({
      owner: "maintainer",
      fingerprint,
      versions: versionsFromReport(report),
      typecheckOutcome: "failure",
      keywordMatches: [],
      reasons: ["latest Paseo typecheck failed"],
    });
    assert.equal(hasPostedMentionComment([], key), false);
    assert.equal(
      hasPostedMentionComment([{ body: "unrelated" }, { body: "also unrelated" }], key),
      false,
    );
    assert.equal(hasPostedMentionComment([{ body: commentBody }], key), true);
    const otherKey = mentionTransitionKey(fingerprint, "success");
    assert.equal(hasPostedMentionComment([{ body: commentBody }], otherKey), false);
    assert.throws(() => hasPostedMentionComment({}, key), /expected an array/);
  });

  test("pending mention lifecycle retries after partial failures without duplicates", () => {
    const report = makeReport();
    const fingerprint = computeFingerprint(report);
    const outcome = "failure";
    const key = mentionTransitionKey(fingerprint, outcome);
    const commentBody = buildOwnerComment({
      owner: "owner",
      fingerprint,
      versions: versionsFromReport(report),
      typecheckOutcome: outcome,
      keywordMatches: [],
      reasons: ["latest Paseo typecheck failed"],
    });
    const base = {
      report,
      fingerprint,
      typecheckOutcome: outcome,
      keywordMatches: [],
      checkedAt: "2026-12-16T00:00:00.000Z",
    };
    const bodyWithPending = buildIssueBody({
      ...base,
      pendingMention: { mentionKey: key, commentBody },
    });

    // Body update succeeded but comment POST failed: the next run recovers the
    // exact pending comment body from the issue body and can retry it.
    const retried = parsePendingMention(bodyWithPending);
    assert.deepEqual(retried, { mentionKey: key, commentBody });

    // If the comment already exists (lost POST response or failed final body
    // clear), the stable comment marker prevents a duplicate mention.
    const comments = [{ body: retried.commentBody }];
    assert.equal(hasPostedMentionComment(comments, retried.mentionKey), true);
    const cleared = stripPendingMentionMarkers(bodyWithPending);
    assert.equal(parsePendingMention(cleared), null);

    // After the pending marker is cleared, the state marker is current and an
    // unchanged follow-up run must not mention the owner again.
    assert.equal(
      shouldMentionOwner({
        previous: parseIssueMarker(cleared),
        fingerprint,
        typecheckOutcome: outcome,
        keywordMatches: [],
      }).mention,
      false,
    );

    // If the body write failed before comment posting, no pending marker was
    // persisted; the next run still sees no previous state and retries normally.
    assert.equal(
      shouldMentionOwner({
        previous: null,
        fingerprint,
        typecheckOutcome: outcome,
        keywordMatches: [],
      }).mention,
      true,
    );
  });

  test("validateLiveEnv requires token/repository and resolves owner and API URL", () => {
    assert.throws(() => validateLiveEnv({ GITHUB_REPOSITORY: "a/b" }), /GITHUB_TOKEN/);
    assert.throws(
      () => validateLiveEnv({ GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "bad" }),
      /OWNER\/REPO/,
    );
    const ctx = validateLiveEnv({
      GITHUB_TOKEN: "t",
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_REPOSITORY_OWNER: "owner",
      MAINTENANCE_OWNER: "@boss",
      GITHUB_API_URL: "https://ghe.example/api/v3/",
    });
    assert.equal(ctx.owner, "boss");
    assert.equal(ctx.apiBase, "https://ghe.example/api/v3");
    assert.equal(ctx.repoOwner, "owner");
    assert.equal(ctx.repoName, "repo");

    const fallbackOwner = validateLiveEnv({
      GITHUB_TOKEN: "t",
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_REPOSITORY_OWNER: "org-owner",
    });
    assert.equal(fallbackOwner.owner, "org-owner");
    assert.equal(fallbackOwner.apiBase, "https://api.github.com");
  });

  test("parseCliArgs accepts --dry-run and DRY_RUN=1", () => {
    assert.deepEqual(parseCliArgs(["--dry-run"], {}), { dryRun: true });
    assert.deepEqual(parseCliArgs([], { DRY_RUN: "1" }), { dryRun: true });
    assert.deepEqual(parseCliArgs([], { DRY_RUN: "true" }), { dryRun: true });
    assert.deepEqual(parseCliArgs([], {}), { dryRun: false });
    assert.deepEqual(parseCliArgs(["--other"], { DRY_RUN: "0" }), { dryRun: false });
  });
});
