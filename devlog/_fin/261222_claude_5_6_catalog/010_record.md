# Claude Opus 5.6 and Sonnet 5.6

Released 2026-12-21. Sources read 2026-12-22: the platform.claude.com overview, migration guide, pricing,
fast-mode, effort, advisor-tool, per-message-effort, progress-updates and Bedrock pages, and
code.claude.com/docs/en/model-config.

## Request contract

One request per field for each model, sent through a local proxy to first-party Anthropic on 2026-12-22.
The proxy hides upstream wording, so the reasons come from the migration guides.

| Field | Opus 5.6 | Sonnet 5.6 |
|---|---|---|
| thinking omitted or adaptive, effort low, effort max | 200 | 200 |
| thinking `disabled` | 400 | 400 |
| thinking `between_tools` | 400 | 400 |
| `tool_choice` any or a named tool | 400 | 400 |
| non-default `temperature` | 400 | 400 |
| assistant prefill | 400 | 400 |

Replaying signed thinking after changing the instructions, and after adding a tool, returned 200 for both
models through the existing recovery path (`structure/transports/anthropic-thinking-recovery.md`).

Sonnet 5.6 differs from Sonnet 5.5, which accepts `between_tools`. Reasoning `none` is sent as low effort.

## Claude Code tiers

Captured with `--model opus` and `--model sonnet` against a local endpoint: 2.1.354 sends 5.6, 2.1.353
sends 5.5. Anthropic asks for 2.1.354 or later with both models, so the automatic tier fill follows the
installed version and keeps 5.5 when the version is unknown.

## Not added

- Fast mode on the Anthropic presets: the Claude API does not offer it for Opus 5.6.
- Bedrock `eu`, `jp` and `au` prefixes: only `global` and `us` exist for 5.6.
- Antigravity (OAuth and ACP): the live CLI model list on 2026-12-22 had no Claude 5.6, and its wire ids
  are one per effort tier, so they cannot be guessed.
- M365 Copilot: its selectors name a model family, with no evidence that they serve 5.6.
- Kiro schema-keyword exceptions: those rest on traffic measured per model (#8756).
- Hosted Advisor pairs: the caller picks the advisor and the proxy forwards it unchanged. Opus 5.6 accepts
  Opus 5 or later, Fable and Mythos advisors. Sonnet 5.6 also accepts itself.
