import type { PluginServerContext } from "@getpaseo/plugin/server";

// claude-mem Paseo gate — spike harness (phase 1, log-only).
//
// Goal (see HANDOFF.md): stop Paseo agents that were *spawned by another agent* from
// being counted by claude-mem, while keeping agents the user launched themselves and
// interactive OpenCode sessions. This file currently only LOGS hook payloads; the
// gating itself (registry + snapshot lookup + launch wrap/env, phase 2) is TODO below.
//
// Verified live on Paseo 0.21.3 (2026-12-15 spike, since removed):
// - agent.create.after / agent.turn.* payloads carry agent.parentAgentId
//   (null for user-launched roots, the spawning agent's id for spawns).
// - agent.open.before fires BEFORE create.after for a new agent, and its request
//   has no parentAgentId field — first-open gating needs a registry seeded from
//   create.after events plus a snapshot/labels lookup on miss.
// - paseo.agents.list({ subscribe: {} }) snapshots carry no parent/label fields;
//   full snapshots (e.g. via the internal DaemonClient, as better-paseo does) do:
//   labels include "paseo.parent-agent-id".
// - opencode provider capabilities at open: appendSystemPrompt/tools/mcpServers = true.

const TAG = "[claude-mem-paseo-gate]";

function log(label: string, obj: unknown) {
  console.log(`${TAG} ${label}`, JSON.stringify(obj));
}

function short(value: unknown, limit = 90): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

export default function contribute(server: PluginServerContext) {
  let seeded = false;

  async function seed(paseo: any) {
    if (seeded) return;
    seeded = true;
    try {
      const res = await paseo.agents.list({ subscribe: {} });
      const entries = ((res as any)?.entries ?? res ?? []) as any[];
      log("seed.agents.list", {
        count: entries.length,
        withParent: entries.filter((entry: any) => (entry?.agent ?? entry)?.parentAgentId).length,
        sample: entries.slice(0, 3).map((entry: any) => {
          const agent = entry?.agent ?? entry;
          return {
            id: agent?.id,
            parentAgentId: agent?.parentAgentId ?? null,
            provider: agent?.provider,
            cwd: agent?.cwd,
            title: short(agent?.title, 50),
          };
        }),
      });
    } catch (error) {
      log("seed.failed", { error: String(error) });
    }
  }

  // TODO(phase2): maintain agentId -> { parentAgentId, background } registry here
  // (create.after below + seeding via the internal DaemonClient fetchAgents),
  // then gate in agent.open.before via wrap+env. Never throw from open.before:
  // a throw/timeout there fails the open. Fail open (return request unchanged)
  // on any uncertainty.

  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    log("create.after", {
      id: agent.id,
      parentAgentId: agent.parentAgentId,
      provider: agent.provider,
      cwd: agent.cwd,
      title: short(agent.title, 70),
      background: agent.background,
      workspaceId: agent.workspaceId,
    });
    void seed(paseo);
  });

  server.addHook("agent.open.before", async ({ request }) => {
    log("open.before", {
      agentId: request.agentId,
      provider: request.provider,
      cwd: request.cwd,
      reason: request.reason,
      purpose: request.purpose,
      title: short(request.title, 70),
      background: request.background,
      labels: request.labels,
      capabilities: request.capabilities,
      envKeys: Object.keys(request.env ?? {}),
    });
    return request;
  });

  server.addHook("agent.turn.before", async ({ agent, turnId }) => {
    log("turn.before", { id: agent.id, parentAgentId: agent.parentAgentId, turnId });
  });

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }) => {
    log("turn.after", { id: agent.id, parentAgentId: agent.parentAgentId, turnId, outcome: outcome.kind });
  });

  server.addHook("agent.close.after", async ({ agent }) => {
    log("close.after", { id: agent.id, parentAgentId: agent.parentAgentId });
  });

  return () => {};
}
