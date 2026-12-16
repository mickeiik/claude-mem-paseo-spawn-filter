import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAgentController } from "./server/agents";
import { readClaudeMemSubagentSettings } from "./server/claude-mem-settings";
import { createGateListener } from "./server/listener";
import { createNotifier } from "./server/notifications";
import { createPluginDirectory } from "./server/plugin-dir";
import { createProviderRegistry } from "./server/providers";
import { createRegistry } from "./server/registry";
import { errorText, log, pluginDataDir, short } from "./server/shared";

// claude-mem Paseo extension — OpenCode only.
//
// The Paseo plugin has no settings of its own: it follows the claude-mem
// OpenCode plugin's settings (CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS and
// CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT, read from claude-mem's settings.json with
// the same defaults/precedence as claude-mem). It supplies the missing Paseo
// provenance so those claude-mem subagent skip settings also cover Paseo
// agents spawned by another agent or launched as background helpers, while
// user-launched roots and sessions outside Paseo stay unchanged.
//
// Mechanism: `agent.open.before` classifies the open and returns it unchanged.
// The OpenCode companion (companion/, auto-installed into the OpenCode plugins
// dir on load) queries this plugin's loopback listener for a per-session
// verdict (classification + claude-mem skip flags) and enforces capture and
// context suppression in-process on the shared server. If the companion is not
// loaded, traffic fails open (normal count) and the user is notified.
//
// Other Paseo providers are unsupported and intentionally untouched: their
// opens are returned unchanged. The provider layout under server/providers/ is
// an internal seam; only OpenCode is implemented and registered.
//
// Rollout: GATE_MODE starts at "log-only" (classification only, request
// unchanged); flip to "enabled" only after live log-only verification.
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

export default function contribute(server: PluginServerContext) {
  const dataDir = pluginDataDir();
  const registry = createRegistry(dataDir);

  const notifier = createNotifier(server);
  const readSettings = () => readClaudeMemSubagentSettings();

  const listener = createGateListener({ registry, dataDir, readSettings });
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
    readSettings,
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
