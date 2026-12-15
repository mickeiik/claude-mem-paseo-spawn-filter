Stops claude-mem from recording sessions belonging to Paseo agents that were
spawned by another agent, or that run as background helpers. Agents the user
launched stay unchanged, and sessions outside Paseo are not affected. OpenCode
is the only provider tested end-to-end; unknown/non-OpenCode providers fail open
unchanged when `launchWrap` is unavailable or unknown.

This plugin is not a claude-mem integration. It does not record memory and does
not inject memory into agents. A claude-mem client integration for the agent's
provider must already be installed and configured on the host. Agents gated by
this plugin receive no memory index either, because their claude-mem traffic is
discarded locally instead of reaching the worker.

The filter is unconditional while the plugin is enabled. It does not follow
claude-mem subagent skip settings. Disable or remove the plugin to have spawned
agents recorded normally again.

When installed, this plugin automatically copies a small companion plugin into
the OpenCode plugins directory on the host. Tested on Paseo 0.21.3 / OpenCode
2.5.1: OpenCode servers load it at the next prompt without a restart. Upstream
does not promise restart-free plugin loading, and OpenCode docs note unwatched
local dependencies may need a restart. Gated OpenCode sessions then run on the
shared server with no extra server process. The first gated agent after
installation triggers a provider refresh for its directory that loads the
companion and confirms activation within seconds. If that confirmation never
arrives, gated agents fall back to a dedicated server per agent. The plugin
sends a Paseo notification when companion coverage fails; the notification is
attempted once per cwd and companion mtime per plugin process (Paseo may dedupe
short-term), and delivery is not guaranteed.

Tested end-to-end with OpenCode agents in Paseo (Paseo 0.21.3 / OpenCode 2.5.1,
2026-12-15). For other Paseo providers, filtering fails open unchanged unless
Paseo reports `launchWrap` support; that provider's claude-mem client must take
the worker URL from the environment. Other providers are not live-tested.

Requires Paseo `>=0.21.3 <0.22.0` (manifest range; not a runtime guarantee).
Latest recorded live verification: Paseo 0.21.3 / OpenCode 2.5.1 on 2026-12-15;
newer upstream versions were not live-tested.
