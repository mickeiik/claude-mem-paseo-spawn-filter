Stops claude-mem from recording sessions belonging to Paseo agents that were
spawned by another agent, or that run as background helpers. Agents the user
launched stay unchanged, and sessions outside Paseo are not affected.

## Scope and supported provider

**Supported provider: OpenCode only** — live-tested with Paseo 0.21.3 /
OpenCode 2.5.1 / claude-mem 17.11.0 plugin. All other Paseo providers are
unsupported and not live-tested. The provider adapter layout under
`server/providers/` is an internal seam for future providers; only OpenCode is
implemented and registered now.

This plugin is the Paseo-side support for claude-mem's
`CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true` behavior. Paseo-spawned agents are
top-level provider sessions, so claude-mem cannot classify them as native
subagents and its native skip behavior does not apply to them; this plugin
supplies that missing Paseo-side enforcement—nothing broader. It is not a
general memory filter and not an all-provider integration. Using this plugin
without `CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true` does not make sense.

Once enabled, filtering is unconditional at runtime and does not read or follow
claude-mem's subagent environment flags; it is the Paseo-side equivalent
enforcement for a claude-mem configuration that sets
`CLAUDE_MEM_SKIP_SUBAGENT_CONTEXT=true`. Disable or remove the plugin to have
spawned agents recorded normally again.

This plugin is not a claude-mem integration. It does not record memory and does
not inject memory into agents. claude-mem's OpenCode plugin must already be
installed and configured on the host. Agents gated by this plugin receive no
memory index either, because their claude-mem traffic is discarded locally
instead of reaching the worker.

## OpenCode companion

When installed, this plugin automatically copies a small companion plugin into
the OpenCode plugins directory on the host. Tested on Paseo 0.21.3 / OpenCode
2.5.1: OpenCode servers load it at the next prompt without a restart. Upstream
does not promise restart-free plugin loading, and OpenCode docs note unwatched
local dependencies may need a restart. Gated OpenCode sessions then run on the
shared server with no extra server process. The first gated agent after
installation triggers a provider refresh for its directory that loads the
companion and confirms activation within seconds. If that confirmation never
arrives, gated OpenCode agents fall back to a dedicated server per agent. The plugin
sends a Paseo notification when companion coverage fails; the notification is
attempted once per cwd and companion mtime per plugin process (Paseo may dedupe
short-term), and delivery is not guaranteed.

For unsupported Paseo providers, opens pass through unchanged/fail open unless
the plugin's generic launchWrap+wrap/discard fallback happens to apply. That
generic code path is not provider support or a supported feature: it can only
apply when Paseo reports `launchWrap` support and that provider's claude-mem
client honors the worker URL from the environment, and it carries no support
guarantee.

Requires Paseo `>=0.21.3 <0.22.0` (manifest range; not a runtime guarantee).
Latest recorded live verification: Paseo 0.21.3 / OpenCode 2.5.1 on 2026-12-15,
and claude-mem 17.11.0 plugin on 2026-12-16; newer upstream versions were not
live-tested.
