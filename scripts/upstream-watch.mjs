#!/usr/bin/env node
// Weekly upstream watcher for claude-mem-paseo-spawn-filter.
//
// Deterministic, Node built-ins only, no LLM. Fetches latest Paseo, OpenCode,
// and claude-mem versions/releases, keeps ONE rolling GitHub issue titled
// "upstream-watch", and mentions the maintainer only on a new state transition
// that needs attention (latest Paseo typecheck failed, or release notes match
// a small set of compatibility-contract keywords).
//
// Run with DRY_RUN=1 or --dry-run to print the report/body/mention preview
// without any GitHub read/write calls for issues (upstream fetches still run).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ISSUE_TITLE = "upstream-watch";
const UPSTREAM_KEYS = ["paseo", "opencode", "claudeMem"];
const UPSTREAM_LABELS = {
  paseo: "Paseo",
  opencode: "OpenCode",
  claudeMem: "claude-mem",
};
const UPSTREAM_REPOS = {
  paseo: "getpaseo/paseo",
  opencode: "anomalyco/opencode",
  claudeMem: "thedotmack/claude-mem",
};
const NPM_PACKAGES = {
  paseo: "@getpaseo/plugin",
  opencode: "@opencode/plugin",
  claudeMem: "claude-mem",
};
const PACKAGE_VERSION = "0.2.2";
const PACKAGE_PASEO_RANGE = JSON.parse(
  readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8"),
).requirements.paseo;
const DEFAULT_GITHUB_API_URL = "https://api.github.com";

export const SEMVER_V_TAG = /^v\d+\.\d+\.\d+$/;

// Coarse, conservative compatibility-contract keywords. Routine release notes
// ("fix X", "improve Y", "add Z") should NOT match these. A match only guides
// triage; it is not proof of a breaking change.
export const CONTRACT_KEYWORDS = Object.freeze([
  { name: "breaking", pattern: /\bbreaking(?:\s+changes?\b|\s*:)/i },
  { name: "deprecation", pattern: /\bdeprecat(?:e|ed|es|ing|ion|ions)\b/i },
  {
    name: "plugin-contract",
    pattern:
      /\b(?:plugin|provider|extension|sdk|hook)s?\s+(?:api|contract|protocol|manifest|lifecycle|interface|version|versions)\b/i,
  },
  {
    name: "provenance-contract",
    pattern:
      /\b(?:parentAgentId|parent[- ]agent[- ]id|agent\.open\.before|agent\.create\.after|agent\.turn\.(?:before|after))\b/i,
  },
  {
    name: "claude-mem-contract",
    pattern:
      /\bclaude[-_]?mem\b[^\n]{0,100}\b(?:worker|api|endpoint|url|plugin|hook|context|inject|memory-context|settings|subagent|skip|port|protocol|breaking|deprecat|compatib)/i,
  },
  {
    name: "opencode-contract",
    pattern:
      /\bopencode\b[^\n]{0,100}\b(?:plugin|hook|server|session|api|protocol|breaking|deprecat|compatib)/i,
  },
  {
    name: "capture-contract",
    pattern:
      /\b(?:CLAUDE_MEM_(?:WORKER_URL|WORKER_PORT|PASEO_GATE_URL|SKIP_SUBAGENT_OBSERVATIONS|SKIP_SUBAGENT_CONTEXT|SKIP_AGENT_TYPES|DATA_DIR)|memory-context|api\/sessions\/(?:init|observations|summarize)|context[- ]inject|memory\s+injection|subagent\s+(?:context|observation)|skip\s+subagent)\b/i,
  },
]);

function assertString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label}: expected a non-empty string`);
  }
  return value;
}

export function normalizeTypecheckOutcome(value) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (["success", "passed", "pass", "ok"].includes(normalized)) return "success";
  if (["failure", "failed", "fail", "error"].includes(normalized)) return "failure";
  return "not-run";
}

export function excerpt(text, maxLength = 240) {
  const normalized = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function escapeTableCell(text) {
  return String(text ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

export function findContractKeywordMatches(text) {
  const haystack = String(text ?? "");
  return CONTRACT_KEYWORDS.filter(({ pattern }) => pattern.test(haystack)).map(
    ({ name }) => name,
  );
}

export function collectKeywordMatches(entries) {
  const matches = [];
  for (const entry of entries) {
    const upstream = assertString(entry?.upstream, "keyword entry upstream");
    const release = entry?.release ?? {};
    const keywords = findContractKeywordMatches(
      `${release.title ?? ""}\n${release.tag ?? ""}\n${release.body ?? ""}`,
    );
    if (keywords.length > 0) {
      matches.push({
        upstream,
        tag: String(release.tag ?? ""),
        title: String(release.title ?? ""),
        keywords,
      });
    }
  }
  return matches;
}

export function versionsFromReport(report) {
  const versions = {};
  for (const key of UPSTREAM_KEYS) {
    versions[key] = assertString(report?.[key]?.version, `${key}.version`);
  }
  return versions;
}

// Stable hash of sorted upstream versions plus commit identity (+gitHead/SHA).
// Object key insertion order does not matter; identical upstream state yields
// the same fingerprint.
export function computeFingerprint(report) {
  const parts = UPSTREAM_KEYS.map((key) => {
    const entry = report?.[key];
    const version = assertString(entry?.version, `${key}.version`);
    const commit =
      entry?.gitHead ?? entry?.npm?.gitHead ?? entry?.release?.sha ?? "";
    return `${key}=${version}@${String(commit)}`;
  }).sort();
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);
}

export function formatMarker(fingerprint, versions) {
  const fp = assertString(fingerprint, "fingerprint");
  if (!/^[0-9a-f]{6,64}$/.test(fp)) throw new Error("fingerprint must be lowercase hex");
  const ordered = {};
  for (const key of UPSTREAM_KEYS) {
    ordered[key] = assertString(versions?.[key], `versions.${key}`);
  }
  return `<!-- upstream-watch:${fp} versions=${JSON.stringify(ordered)} -->`;
}

export function parseIssueMarker(body) {
  if (typeof body !== "string") return null;
  const marker = body.match(
    /<!--\s*upstream-watch:([0-9a-f]{6,64})\s+versions=(\{[^}]*\})\s*-->/,
  );
  if (!marker) return null;
  let versions;
  try {
    versions = JSON.parse(marker[2]);
  } catch {
    return null;
  }
  if (!versions || typeof versions !== "object" || Array.isArray(versions)) return null;
  const typecheck = body.match(/<!--\s*upstream-watch-typecheck:([a-z-]+)\s*-->/);
  return {
    fingerprint: marker[1],
    versions,
    typecheckOutcome: typecheck ? normalizeTypecheckOutcome(typecheck[1]) : null,
  };
}

export function mentionTransitionKey(fingerprint, typecheckOutcome) {
  const fp = assertString(fingerprint, "fingerprint");
  if (!/^[0-9a-f]{6,64}$/.test(fp)) throw new Error("fingerprint must be lowercase hex");
  return `${fp}-${normalizeTypecheckOutcome(typecheckOutcome)}`;
}

export function formatMentionMarker(mentionKey) {
  const key = assertString(mentionKey, "mentionKey");
  if (!/^[0-9a-f]{6,64}-(?:success|failure|not-run)$/.test(key)) {
    throw new Error("mentionKey must be <hex-fingerprint>-<typecheck-outcome>");
  }
  return `<!-- upstream-watch-mention:${key} -->`;
}

export function formatPendingMentionMarker(mentionKey, commentBody) {
  formatMentionMarker(mentionKey);
  const body = assertString(commentBody, "commentBody");
  const encoded = Buffer.from(body, "utf8").toString("base64url");
  return `<!-- upstream-watch-pending-mention:${mentionKey} body=${encoded} -->`;
}

export function parsePendingMention(body) {
  if (typeof body !== "string") return null;
  const marker = body.match(
    /<!--\s*upstream-watch-pending-mention:([0-9a-f]{6,64}-(?:success|failure|not-run))\s+body=([A-Za-z0-9_-]+)\s*-->/,
  );
  if (!marker) return null;
  try {
    const commentBody = Buffer.from(marker[2], "base64url").toString("utf8");
    if (!commentBody.trim()) return null;
    return { mentionKey: marker[1], commentBody };
  } catch {
    return null;
  }
}

export function stripPendingMentionMarkers(body) {
  return String(body ?? "")
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*<!--\s*upstream-watch-pending-mention:[0-9a-f]{6,64}-(?:success|failure|not-run)\s+body=[A-Za-z0-9_-]+\s*-->\s*$/.test(
          line,
        ),
    )
    .join("\n");
}

export function hasPostedMentionComment(comments, mentionKey) {
  if (!Array.isArray(comments)) {
    throw new Error("GitHub API issue comments: expected an array");
  }
  const marker = formatMentionMarker(mentionKey);
  return comments.some(
    (comment) =>
      comment &&
      typeof comment === "object" &&
      typeof comment.body === "string" &&
      comment.body.includes(marker),
  );
}

export function selectLatestOpenCodeRelease(releases) {
  if (!Array.isArray(releases)) {
    throw new Error("OpenCode releases: expected an array");
  }
  return (
    releases.find(
      (release) =>
        release &&
        typeof release === "object" &&
        release.draft !== true &&
        release.prerelease !== true &&
        typeof release.tag_name === "string" &&
        SEMVER_V_TAG.test(release.tag_name),
    ) ?? null
  );
}

export function normalizeRelease(raw, label, fallbackUrl = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label}: release payload is not an object`);
  }
  const tag = assertString(raw.tag_name, `${label}.tag_name`).trim();
  const url = String(raw.html_url || fallbackUrl || "").trim();
  if (!/^https?:\/\//.test(url)) throw new Error(`${label}: release URL missing`);
  const title = String(raw.name ?? "").trim() || tag;
  return {
    tag,
    title,
    url,
    body: typeof raw.body === "string" ? raw.body : "",
    targetCommitish:
      typeof raw.target_commitish === "string" ? raw.target_commitish.trim() : null,
  };
}

export function buildIssueBody({
  report,
  fingerprint,
  typecheckOutcome,
  keywordMatches = [],
  checkedAt = new Date().toISOString(),
  repository = null,
  workflowRunUrl = null,
  pendingMention = null,
}) {
  const versions = versionsFromReport(report);
  const outcome = normalizeTypecheckOutcome(typecheckOutcome);
  const lines = [];
  lines.push(formatMarker(fingerprint, versions));
  lines.push(`<!-- upstream-watch-typecheck:${outcome} -->`);
  if (pendingMention) {
    lines.push(
      formatPendingMentionMarker(pendingMention.mentionKey, pendingMention.commentBody),
    );
  }
  lines.push(`_Last checked: ${checkedAt}_`);
  if (workflowRunUrl && /^https?:\/\//.test(String(workflowRunUrl))) {
    lines.push(`_Workflow run: ${workflowRunUrl}_`);
  }
  lines.push("");
  lines.push(
    "Rolling upstream drift report for **claude-mem-paseo-spawn-filter**. " +
      "Routine updates edit this issue silently; the maintainer is mentioned only on a new state transition that needs attention.",
  );
  lines.push("");
  lines.push(`Latest Paseo typecheck outcome: \`${outcome}\``);
  lines.push(
    `Supported Paseo range in \`paseo-plugin.json\`: \`${PACKAGE_PASEO_RANGE}\` (manifest range is not a runtime guarantee).`,
  );
  lines.push("");
  lines.push("| Upstream | Version | Commit | Release | Notes excerpt |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const key of UPSTREAM_KEYS) {
    const entry = report[key];
    const label = UPSTREAM_LABELS[key];
    const version = escapeTableCell(
      `\`${NPM_PACKAGES[key]}\` \`${entry.version}\``,
    );
    const commit = entry.gitHead ? `\`${escapeTableCell(entry.gitHead)}\`` : "—";
    const releaseLink = `[${escapeTableCell(entry.release?.tag ?? entry.version)}](${entry.release?.url ?? ""})`;
    const title = entry.release?.title ? `**${entry.release.title}**: ` : "";
    const notes = escapeTableCell(`${title}${entry.release?.excerpt ?? ""}`) || "—";
    lines.push(`| ${label} | ${version} | ${commit} | ${releaseLink} | ${notes} |`);
  }
  lines.push("");
  if (Array.isArray(keywordMatches) && keywordMatches.length > 0) {
    lines.push("Compatibility-contract keyword matches:");
    for (const match of keywordMatches) {
      lines.push(
        `- **${UPSTREAM_LABELS[match.upstream] ?? match.upstream}** \`${match.tag}\`: ${match.keywords.join(", ")}`,
      );
    }
  } else {
    lines.push("Compatibility-contract keyword matches: none");
  }
  lines.push("");
  const llmDocs = repository
    ? `https://github.com/${repository}/blob/main/docs/maintenance/LLM/README.md`
    : "docs/maintenance/LLM/README.md";
  lines.push(
    `Maintenance workflow, prompts, and handoff contract: [docs/maintenance/LLM/README.md](${llmDocs}).`,
  );
  lines.push(
    "The watcher does not use an LLM, does not modify the repository, and does not tag or release.",
  );
  return `${lines.join("\n")}\n`;
}

export function shouldMentionOwner({
  previous = null,
  fingerprint,
  typecheckOutcome,
  keywordMatches = [],
}) {
  const outcome = normalizeTypecheckOutcome(typecheckOutcome);
  const previousFingerprint = previous?.fingerprint ?? null;
  const previousOutcome = previous?.typecheckOutcome
    ? normalizeTypecheckOutcome(previous.typecheckOutcome)
    : null;
  const newState =
    !previous ||
    previousFingerprint !== fingerprint ||
    previousOutcome !== outcome;
  const reasons = [];
  if (newState) {
    if (outcome === "failure") reasons.push("latest Paseo typecheck failed");
    if (Array.isArray(keywordMatches) && keywordMatches.length > 0) {
      reasons.push("release notes matched compatibility-contract keywords");
    }
  }
  return { mention: reasons.length > 0, newState, reasons };
}

export function buildOwnerComment({
  owner,
  fingerprint,
  versions,
  typecheckOutcome,
  keywordMatches = [],
  reasons = [],
}) {
  const login = assertString(owner, "owner").replace(/^@+/, "");
  const outcome = normalizeTypecheckOutcome(typecheckOutcome);
  const lines = [];
  lines.push(
    `@${login} upstream-watch needs attention on a new state transition (\`${fingerprint}\`).`,
  );
  lines.push("");
  if (reasons.length > 0) {
    lines.push("Reasons:");
    for (const reason of reasons) lines.push(`- ${reason}`);
    lines.push("");
  }
  lines.push(`Latest Paseo typecheck: \`${outcome}\``);
  lines.push(`Versions: \`${JSON.stringify(versions)}\``);
  if (Array.isArray(keywordMatches) && keywordMatches.length > 0) {
    lines.push("");
    lines.push("Contract keyword matches:");
    for (const match of keywordMatches) {
      lines.push(
        `- **${UPSTREAM_LABELS[match.upstream] ?? match.upstream}** ${match.title || match.tag} (\`${match.tag}\`): ${match.keywords.join(", ")}`,
      );
    }
  }
  lines.push("");
  lines.push(
    "See the rolling `upstream-watch` issue for the full table and next steps (`docs/maintenance/LLM/README.md`).",
  );
  lines.push(formatMentionMarker(mentionTransitionKey(fingerprint, outcome)));
  return `${lines.join("\n")}\n`;
}

export function validateLiveEnv(env = process.env) {
  const token = String(env.GITHUB_TOKEN ?? "").trim();
  if (!token) {
    throw new Error(
      "GITHUB_TOKEN is required for a live run (use DRY_RUN=1 or --dry-run to preview)",
    );
  }
  const repository = String(env.GITHUB_REPOSITORY ?? "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("GITHUB_REPOSITORY must be set to OWNER/REPO for a live run");
  }
  const [repoOwner, repoName] = repository.split("/");
  const owner = String(
    env.MAINTENANCE_OWNER || env.GITHUB_REPOSITORY_OWNER || repoOwner || "",
  )
    .trim()
    .replace(/^@+/, "");
  if (!owner || /\s/.test(owner)) {
    throw new Error("MAINTENANCE_OWNER or GITHUB_REPOSITORY_OWNER must be a valid GitHub login");
  }
  const apiBase = String(env.GITHUB_API_URL || DEFAULT_GITHUB_API_URL)
    .trim()
    .replace(/\/+$/, "");
  if (!/^https?:\/\//.test(apiBase)) {
    throw new Error("GITHUB_API_URL must be an http(s) URL");
  }
  const workflowRunUrl = String(env.WORKFLOW_RUN_URL ?? "").trim() || null;
  return { token, repository, repoOwner, repoName, owner, apiBase, workflowRunUrl };
}

export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const dryRun =
    argv.includes("--dry-run") ||
    String(env.DRY_RUN ?? "").trim() === "1" ||
    String(env.DRY_RUN ?? "").trim().toLowerCase() === "true";
  return { dryRun };
}

async function fetchJson(url, label, headers = {}) {
  let response;
  try {
    response = await fetch(url, {
      headers: {
        accept: "application/json",
        "user-agent": `claude-mem-paseo-spawn-filter/${PACKAGE_VERSION} upstream-watch`,
        ...headers,
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new Error(`${label}: fetch failed (${error?.message ?? String(error)})`);
  }
  if (!response.ok) {
    throw new Error(`${label}: HTTP ${response.status}`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`${label}: invalid JSON (${error?.message ?? String(error)})`);
  }
}

function githubHeaders(token) {
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

function encodeNpmPackage(pkg) {
  return encodeURIComponent(pkg).replace(/^%40/i, "@");
}

async function fetchNpmLatest(pkg) {
  const label = `npm ${pkg}`;
  const url = `https://registry.npmjs.org/${encodeNpmPackage(pkg)}/latest`;
  const data = await fetchJson(url, label);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${label}: latest payload is not an object`);
  }
  const version = assertString(data.version, `${label}.version`).trim();
  const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : pkg;
  const gitHead =
    typeof data.gitHead === "string" && data.gitHead.trim() ? data.gitHead.trim() : null;
  return {
    name,
    version,
    gitHead,
    url: `https://www.npmjs.com/package/${name}/v/${version}`,
  };
}

async function fetchLatestRelease(ctx, repo) {
  const data = await fetchJson(
    `${ctx.apiBase}/repos/${repo}/releases/latest`,
    `${repo} latest release`,
    githubHeaders(ctx.token),
  );
  return normalizeRelease(data, repo, `https://github.com/${repo}/releases`);
}

async function fetchOpenCodeRelease(ctx) {
  const repo = UPSTREAM_REPOS.opencode;
  const releases = await fetchJson(
    `${ctx.apiBase}/repos/${repo}/releases?per_page=100`,
    `${repo} releases`,
    githubHeaders(ctx.token),
  );
  const chosen = selectLatestOpenCodeRelease(releases);
  if (chosen) {
    return normalizeRelease(
      chosen,
      "OpenCode release",
      `https://github.com/${repo}/releases/tag/${encodeURIComponent(chosen.tag_name)}`,
    );
  }
  // Fallback for repos whose releases feed has no plain vX.Y.Z release yet:
  // filter tags with the same semver regex instead of trusting feed order.
  const tags = await fetchJson(
    `${ctx.apiBase}/repos/${repo}/tags?per_page=100`,
    `${repo} tags`,
    githubHeaders(ctx.token),
  );
  if (!Array.isArray(tags)) throw new Error(`${repo} tags: expected an array`);
  const tag = tags.find(
    (item) => item && typeof item.name === "string" && SEMVER_V_TAG.test(item.name),
  );
  if (!tag) throw new Error(`${repo}: no release or tag matching /^v\\d+\\.\\d+\\.\\d+$/`);
  return normalizeRelease(
    {
      tag_name: tag.name,
      name: tag.name,
      html_url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag.name)}`,
      body: "",
      target_commitish: null,
    },
    "OpenCode tag",
    `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag.name)}`,
  );
}

async function resolveReleaseSha(ctx, repo, release) {
  if (release.targetCommitish && /^[0-9a-f]{40}$/.test(release.targetCommitish)) {
    return release.targetCommitish;
  }
  const data = await fetchJson(
    `${ctx.apiBase}/repos/${repo}/commits/${encodeURIComponent(release.tag)}`,
    `${repo} commit for ${release.tag}`,
    githubHeaders(ctx.token),
  );
  const sha = data?.sha;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`${repo}: commit for ${release.tag} did not return a 40-hex SHA`);
  }
  return sha;
}

function makeEntry(npm, release, sha) {
  return {
    version: npm.version,
    gitHead: npm.gitHead ?? sha ?? null,
    npm,
    release: {
      tag: release.tag,
      title: release.title,
      url: release.url,
      sha,
      excerpt: excerpt(release.body, 240),
    },
  };
}

export async function fetchUpstreamState(ctx) {
  const [paseoNpm, opencodeNpm, claudeMemNpm] = await Promise.all([
    fetchNpmLatest(NPM_PACKAGES.paseo),
    fetchNpmLatest(NPM_PACKAGES.opencode),
    fetchNpmLatest(NPM_PACKAGES.claudeMem),
  ]);

  const paseoRaw = await fetchLatestRelease(ctx, UPSTREAM_REPOS.paseo);
  const opencodeRaw = await fetchOpenCodeRelease(ctx);
  const claudeMemRaw = await fetchLatestRelease(ctx, UPSTREAM_REPOS.claudeMem);

  const [paseoSha, opencodeSha, claudeMemSha] = await Promise.all([
    resolveReleaseSha(ctx, UPSTREAM_REPOS.paseo, paseoRaw),
    resolveReleaseSha(ctx, UPSTREAM_REPOS.opencode, opencodeRaw),
    resolveReleaseSha(ctx, UPSTREAM_REPOS.claudeMem, claudeMemRaw),
  ]);

  const report = {
    paseo: makeEntry(paseoNpm, paseoRaw, paseoSha),
    opencode: makeEntry(opencodeNpm, opencodeRaw, opencodeSha),
    claudeMem: makeEntry(claudeMemNpm, claudeMemRaw, claudeMemSha),
  };
  const keywordMatches = collectKeywordMatches([
    { upstream: "paseo", release: paseoRaw },
    { upstream: "opencode", release: opencodeRaw },
    { upstream: "claudeMem", release: claudeMemRaw },
  ]);
  return { report, keywordMatches };
}

async function githubIssueApi(ctx, method, path, body = undefined) {
  const url = path.startsWith("http") ? path : `${ctx.apiBase}${path}`;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...githubHeaders(ctx.token),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new Error(`GitHub API ${method} ${path}: fetch failed (${error?.message ?? String(error)})`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `GitHub API ${method} ${path}: HTTP ${response.status}${text ? ` (${excerpt(text, 200)})` : ""}`,
    );
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `GitHub API ${method} ${path}: invalid JSON (${error?.message ?? String(error)})`,
    );
  }
}

async function findRollingIssue(ctx) {
  for (let page = 1; page <= 10; page += 1) {
    const issues = await githubIssueApi(
      ctx,
      "GET",
      `/repos/${ctx.repository}/issues?state=open&per_page=100&page=${page}`,
    );
    if (!Array.isArray(issues)) {
      throw new Error("GitHub API issues list: expected an array");
    }
    const match = issues.find(
      (issue) =>
        issue &&
        !issue.pull_request &&
        typeof issue.title === "string" &&
        issue.title.trim() === ISSUE_TITLE,
    );
    if (match) return match;
    if (issues.length < 100) break;
  }
  return null;
}

async function listIssueComments(ctx, issueNumber) {
  const comments = [];
  for (let page = 1; page <= 10; page += 1) {
    const pageComments = await githubIssueApi(
      ctx,
      "GET",
      `/repos/${ctx.repository}/issues/${issueNumber}/comments?per_page=100&page=${page}`,
    );
    if (!Array.isArray(pageComments)) {
      throw new Error("GitHub API issue comments: expected an array");
    }
    comments.push(...pageComments);
    if (pageComments.length < 100) break;
  }
  return comments;
}

async function ensurePendingMentionComment(ctx, issueNumber, pending) {
  const comments = await listIssueComments(ctx, issueNumber);
  if (hasPostedMentionComment(comments, pending.mentionKey)) {
    console.log(
      `owner mention for transition ${pending.mentionKey} already exists on #${issueNumber}; not reposting`,
    );
    return false;
  }
  await githubIssueApi(
    ctx,
    "POST",
    `/repos/${ctx.repository}/issues/${issueNumber}/comments`,
    { body: pending.commentBody },
  );
  console.log(`posted owner mention comment on #${issueNumber} for ${pending.mentionKey}`);
  return true;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { dryRun } = parseCliArgs(argv, env);
  const live = dryRun ? null : validateLiveEnv(env);
  const ctx = live
    ? live
    : {
        token: String(env.GITHUB_TOKEN ?? "").trim() || null,
        apiBase: String(env.GITHUB_API_URL || DEFAULT_GITHUB_API_URL)
          .trim()
          .replace(/\/+$/, ""),
      };

  const { report, keywordMatches } = await fetchUpstreamState(ctx);
  const fingerprint = computeFingerprint(report);
  const versions = versionsFromReport(report);
  const typecheckOutcome = normalizeTypecheckOutcome(env.LATEST_TYPECHECK_OUTCOME);
  const checkedAt = new Date().toISOString();

  if (dryRun) {
    const owner = String(
      env.MAINTENANCE_OWNER || env.GITHUB_REPOSITORY_OWNER || "OWNER",
    )
      .trim()
      .replace(/^@+/, "");
    const decision = shouldMentionOwner({
      previous: null,
      fingerprint,
      typecheckOutcome,
      keywordMatches,
    });
    const body = buildIssueBody({
      report,
      fingerprint,
      typecheckOutcome,
      keywordMatches,
      checkedAt,
      repository: String(env.GITHUB_REPOSITORY ?? "").trim() || null,
      workflowRunUrl: String(env.WORKFLOW_RUN_URL ?? "").trim() || null,
    });
    console.log("DRY RUN: no GitHub issue API reads or writes performed.");
    console.log(
      JSON.stringify(
        {
          fingerprint,
          versions,
          typecheckOutcome,
          report,
          keywordMatches,
          mentionWouldBeConsidered: decision.mention,
          mentionReasons: decision.reasons,
        },
        null,
        2,
      ),
    );
    console.log("\n--- Rolling issue `upstream-watch` body ---\n");
    console.log(body);
    if (decision.mention) {
      console.log("\n--- Owner comment preview (no previous issue state assumed) ---\n");
      console.log(
        buildOwnerComment({
          owner,
          fingerprint,
          versions,
          typecheckOutcome,
          keywordMatches,
          reasons: decision.reasons,
        }),
      );
      console.log("Owner mention preview only; live runs compare the previous issue marker/state.");
    } else {
      console.log("\nNo owner mention would be posted.");
    }
    return { dryRun: true, fingerprint, versions, typecheckOutcome, keywordMatches, report };
  }

  const existing = await findRollingIssue(live);
  const previous = existing ? parseIssueMarker(existing.body ?? "") : null;
  const existingPending = existing ? parsePendingMention(existing.body ?? "") : null;
  const decision = shouldMentionOwner({
    previous,
    fingerprint,
    typecheckOutcome,
    keywordMatches,
  });

  // Finish any mention left pending by an earlier partial failure before
  // writing the current state. Dedupe uses a stable marker inside the comment,
  // so a lost response or failed body-clear cannot produce a second mention.
  if (existing && existingPending) {
    await ensurePendingMentionComment(live, existing.number, existingPending);
  }

  const pendingMention = decision.mention
    ? {
        mentionKey: mentionTransitionKey(fingerprint, typecheckOutcome),
        commentBody: buildOwnerComment({
          owner: live.owner,
          fingerprint,
          versions,
          typecheckOutcome,
          keywordMatches,
          reasons: decision.reasons,
        }),
      }
    : null;
  const bodyOptions = {
    report,
    fingerprint,
    typecheckOutcome,
    keywordMatches,
    checkedAt,
    repository: live.repository,
    workflowRunUrl: live.workflowRunUrl,
  };
  // Persist the pending-mention marker together with the new state before
  // posting the comment. If the comment POST fails, the next run retries it.
  const body = buildIssueBody({ ...bodyOptions, pendingMention });
  let issue;
  if (existing) {
    const updated = await githubIssueApi(
      live,
      "PATCH",
      `/repos/${live.repository}/issues/${existing.number}`,
      { body },
    );
    issue = updated && typeof updated === "object" ? updated : existing;
    console.log(
      `updated rolling issue #${existing.number} (fingerprint=${fingerprint}, typecheck=${typecheckOutcome}, stateChanged=${decision.newState}, mention=${decision.mention})`,
    );
  } else {
    const created = await githubIssueApi(
      live,
      "POST",
      `/repos/${live.repository}/issues`,
      { title: ISSUE_TITLE, body },
    );
    if (!created || typeof created.number !== "number") {
      throw new Error("GitHub API create issue: response missing issue number");
    }
    issue = created;
    console.log(
      `created rolling issue #${issue.number} (fingerprint=${fingerprint}, typecheck=${typecheckOutcome}, mention=${decision.mention})`,
    );
  }
  if (pendingMention) {
    await ensurePendingMentionComment(live, issue.number, pendingMention);
    // Clear the pending marker only after the comment is confirmed present. A
    // failure here leaves the pending marker; the next run sees the comment
    // marker, skips reposting, and retries this clear.
    await githubIssueApi(
      live,
      "PATCH",
      `/repos/${live.repository}/issues/${issue.number}`,
      { body: buildIssueBody({ ...bodyOptions, pendingMention: null }) },
    );
  }
  return {
    dryRun: false,
    issueNumber: issue.number,
    fingerprint,
    versions,
    typecheckOutcome,
    mention: decision.mention,
    keywordMatches,
    report,
  };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
const isMain = invokedPath !== null && pathToFileURL(invokedPath).href === import.meta.url;

if (isMain) {
  main().catch((error) => {
    console.error(`upstream-watch failed: ${error?.message ?? String(error)}`);
    process.exitCode = 1;
  });
}
