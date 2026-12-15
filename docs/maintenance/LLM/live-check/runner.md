# Live-check runner setup

[Back to the LLM maintenance overview](../README.md) · [Live-check prompt](prompt.md)

- **Live-check runner:** repository checkout, network access, `gh`, Node/npm,
  and git, plus Paseo CLI/daemon, OpenCode, and a claude-mem worker; disposable
  test-provider credentials supplied by you from the runner's secret store.
  Strict disposable `PASEO_HOME`, `OPENCODE_CONFIG_DIR`, workspace, and
  worker/data directories; never use production homes, configs, sessions, or
  data. Clean temp directories and processes after every run; redact
  credentials, tokens (including gate tokens), and private paths from
  logs/evidence. Trigger on `needs-live-check` or poll.
