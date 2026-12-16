import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAgentController } from "./server/agents";
import { createGateListener } from "./server/listener";
import { createNotifier } from "./server/notifications";
import { createPluginDirectory } from "./server/plugin-dir";
import { createProviderRegistry } from "./server/providers";
import { createRegistry } from "./server/registry";
import { errorText, log, pluginDataDir, short } from "./server/shared";

// claude-mem Paseo gate — phase 2.
//
// Supported provider: OpenCode only. Other Paseo providers are unsupported and
// not live-tested; they open unchanged/fail open unless the generic launchWrap
// fallback happens to apply. This plugin is the Paseo-side equivalent
// enforcement for a claude-mem configuration that sets
// CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true; it does not read that flag at runtime.
// The provider adapter layout under server/providers/ is an internal seam; only
// OpenCode is implemented and registered now.
//
// Goal: stop Paseo agents that were *spawned by another agent*
// (or background helpers) from being counted by claude-mem, while keeping
// agents the user launched themselves and interactive OpenCode sessions.
//
// Mechanism: `agent.open.before` returns a launch wrap + env
// (CLAUDE_MEM_WORKER_URL -> a loopback discard listener this plugin runs) for
// gated opens. OpenCode starts a dedicated server for wrapped sessions whose
// process env carries that URL, so the claude-mem client inside prefers the
// discard listener over its settings.json worker URL: capture succeeds
// silently (200 {}) and nothing reaches CT 124.
//
// Rollout: GATE_MODE starts at "log-only" (classification only, request
// unchanged); flip to "enabled" only after live log-only verification.
//
// For the opencode provider, a companion OpenCode plugin (companion/,
// auto-installed into the OpenCode plugins dir on load) suppresses capture
// in-process on the shared server — verdicts by session id from the
// loopback listener, backed by the agentId -> sessionId mapping learned
// from snapshots. While coverage is unproven (companion just installed, no
// prompt has hot-loaded it yet), the wrap+env fallback above remains in
// force. Tested on Paseo 0.21.3 / OpenCode 2.5.1: servers reload plugins at
// prompt time without a restart; upstream does not promise restart-free
// loading and OpenCode docs note unwatched local dependencies may need a
// restart. Unsupported non-OpenCode providers are not claimed supported; the
// generic wrap+env fallback only applies when launchWrap support is confirmed
// and the provider's claude-mem client honors the env URL, otherwise opens
// fail open unchanged.
//
// Verified live on Paseo 0.21.3 (2026-12-15 spike + phases 2-3):
// - agent.create.after / agent.turn.* payloads carry agent.parentAgentId
//   (null for user-launched roots, the spawning agent's id for spawns).
// - agent.open.before fires BEFORE create.after for a new agent, and its
//   request carries labels (including "paseo.parent-agent-id" for spawns)
//   but no top-level parentAgentId field.
// - Seeding uses the internal DaemonClient (feature-detected, like
//   better-paseo) because public snapshots lack the direct parentAgentId
//   field; snapshots do carry labels["paseo.parent-agent-id"].
// - opencode provider supports launchWrap; a wrapped session gets a dedicated
//   server started with the final hook env.

export default function contribute(server: PluginServerContext) {
  const dataDir = pluginDataDir();
  const registry = createRegistry(dataDir);

  const notifier = createNotifier(server);

  const listener = createGateListener({ registry, dataDir });
  listener.start();

  const pluginDir = createPluginDirectory();
  const providers = createProviderRegistry({
    pluginDir,
    heartbeats: listener.heartbeats,
    sendPaseoNotification: notifier.sendPaseoNotification,
  });
  pluginDir.start();

  const agents = createAgentController({
    registry,
    notifier,
    discardState: listener.discardState,
    isDiscardListening: listener.isListening,
    pluginDir,
    providers,
  });

  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    try {
      log("create.after", {
        id: agent.id,
        parentAgentId: agent.parentAgentId,
        provider: agent.provider,
        cwd: agent.cwd,
        title: short(agent.title, 70),
        background: agent.background,
        workspaceId: agent.workspaceId,
      });
      agents.recordAgent(agent);
      agents.observeAgent(agent, paseo);
    } catch (error) {
      log("create.after.error", { error: errorText(error) });
    }
    agents.ensureAgentUpdates(paseo);
    void agents.ensureSeeded();
  });

  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    try {
      agents.ensureAgentUpdates(paseo);
      void agents.ensureSeeded();
      log("open.before", {
        agentId: request.agentId,
        provider: request.provider,
        cwd: request.cwd,
        reason: request.reason,
        purpose: request.purpose,
        title: short(request.title, 70),
        background: request.background,
        labelKeys: Object.keys(request.labels ?? {}),
        capabilities: request.capabilities,
        envKeys: Object.keys(request.env ?? {}),
      });
      return await agents.classifyOpen(request, paseo);
    } catch (error) {
      log("open.before.error", { agentId: request?.agentId ?? null, error: errorText(error) });
      notifier.notifyFailOpenFailure("open-before-error", {
        agentId: request?.agentId ?? null,
        cwd: request?.cwd ?? null,
        provider: request?.provider ?? null,
        classification: "unknown",
        skipReason: "open-before-error",
        error: errorText(error),
      });
      return request;
    }
  });

  server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    try {
      log("turn.before", { id: agent.id, parentAgentId: agent.parentAgentId, turnId });
      agents.recordAgent(agent);
      agents.observeAgent(agent, paseo);
    } catch (error) {
      log("turn.before.error", { error: errorText(error) });
    }
    agents.ensureAgentUpdates(paseo);
    void agents.ensureSeeded();
  });

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }) => {
    try {
      log("turn.after", { id: agent.id, parentAgentId: agent.parentAgentId, turnId, outcome: outcome.kind });
      agents.recordAgent(agent);
    } catch (error) {
      log("turn.after.error", { error: errorText(error) });
    }
  });

  server.addHook("agent.close.after", async ({ agent }) => {
    try {
      log("close.after", { id: agent.id, parentAgentId: agent.parentAgentId });
      agents.recordAgent(agent);
    } catch (error) {
      log("close.after.error", { error: errorText(error) });
    }
  });

  server.addHook("agent.archive.after", async ({ agent, archivedAt }) => {
    try {
      log("archive.after", { id: agent.id, parentAgentId: agent.parentAgentId, archivedAt });
      agents.recordAgent(agent);
    } catch (error) {
      log("archive.after.error", { error: errorText(error) });
    }
  });

  return async () => {
    await listener.dispose();
    await providers.cleanup();
  };
}
