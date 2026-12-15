Stops claude-mem from recording sessions belonging to Paseo agents that were
spawned by another agent, or that run as background helpers, regardless of
provider. Agents the user launched stay unchanged, and sessions outside Paseo
are not affected.

This plugin is not a claude-mem integration. It does not record memory and does
not inject memory into agents. A claude-mem client integration for the agent's
provider must already be installed and configured on the host. Agents gated by
this plugin receive no memory index either, because their claude-mem traffic is
discarded locally instead of reaching the worker.

The filter is unconditional while the plugin is enabled. It does not follow
claude-mem subagent skip settings. Disable or remove the plugin to have spawned
agents recorded normally again.

When installed, this plugin automatically copies a small companion plugin into
the OpenCode plugins directory on the host. No manual steps or restart are
needed: OpenCode servers load it at the next prompt. Gated OpenCode sessions
then run on the shared server with no extra server process. The first gated
agent after installation triggers a provider refresh for its directory that
loads the companion and confirms activation within seconds. If that
confirmation never arrives, gated agents fall back to a dedicated server per
agent (about 300 MB of RAM each while open) and you are notified once.

Tested end-to-end with OpenCode agents in Paseo. For other Paseo providers it
should work the same way, provided the provider passes the plugin's launch wrap
and environment into the agent process and that provider's claude-mem client
takes the worker URL from the environment. This is not yet tested for other
providers.

Requires Paseo 0.21.3 or newer.
