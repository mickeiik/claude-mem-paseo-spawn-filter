# Triage runner setup

[Back to the LLM maintenance overview](../README.md) · [Triage prompt](prompt.md)

- **Triage runner:** repository checkout, network access, `gh`, Node/npm, git.
  GitHub permissions: issues/PR read/write and label/comment write; contents
  write limited to `agent/*` branches if it also performs branch work; no
  tag/release/admin permissions. Schedule it after the weekly watcher (see
  [checklist](../README.md#concise-setup-checklist)) or trigger it on
  `upstream-watch` updates.
