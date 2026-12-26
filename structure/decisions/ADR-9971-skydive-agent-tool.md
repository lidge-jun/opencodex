# ADR-9971 — One-shot Skydive answers for coding agents

Contract owner [ChatGPT Desktop](../clients/chatgpt-desktop.md#one-shot-answers-for-agents)

[Decision Log]

- Purpose — let an agent in an existing Codex session ask the operator's Skydive model about an image.
- Constraint — `ask` returned at most 240 characters on one line and one message for every failure. Codex denies network access to sandboxed shell commands by default, so such a command cannot reach the proxy. The WebRTC listener needs a peer that streams video.
- Alternatives — document the shell command only, inject a proxy-owned tool like the advisor, register the tool automatically, or serve a stdio MCP host.
- Choice — a stdio MCP host that the operator registers with explicit folders. It shares one request path with `ask`, which gains full answers and `--json`.
- Rationale — a proxy-owned tool would make the proxy read local paths chosen by a model, and a proxy may run on another machine. Automatic registration would send images without a decision by the operator. A stdio host runs beside the agent and leaves approval to its client.
- Impact — the host is outside the agent's sandbox, so it verifies each file itself and exposes no screen capture. Codex's own computer use already captures single windows. A failure after sending is reported as unconfirmed instead of failed, because a retry could disclose and bill the image twice. The worker still needs its separate Python environment.
