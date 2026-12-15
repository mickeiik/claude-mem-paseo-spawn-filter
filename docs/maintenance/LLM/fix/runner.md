# Fix runner setup

[Back to the LLM maintenance overview](../README.md) · [Fix prompt](prompt.md)

- **Fix runner:** repository checkout, git push permission to `agent/*`
  branches, `gh` issue/PR write, Node/npm, git. Fresh worktree per attempt; no
  Paseo stack required. Concurrency limit one per fingerprint. No
  tag/release/main-push permissions. Trigger on `needs-fix`.
