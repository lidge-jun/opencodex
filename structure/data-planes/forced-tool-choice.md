# Forced tool choice on Claude

`src/protocols/forced-tool-choice.ts` owns the rule for a forced `tool_choice` on a Claude model listed by
`rejectsForcedToolChoice` (`src/adapters/anthropic-model-contract.ts`): refuse by default, `auto` for OpenCode 1.x,
and `protocols.forcedToolChoice` wins over both. The User-Agent reaches nothing but this rule.
`src/server/responses/mandatory-tool-choice.ts` applies it after the route and wire settle and before any send, so a
refusal records no attempt, cooldown, health or spend. Combo and policy candidates carry the refusal as a local skip
that names the model; the client gets the 400 only when no candidate can honor the choice. The Anthropic adapter still
sends `auto`, and the trace reason says why the request was allowed through. The native Messages lane declines with
`forced-tool-choice`, leaving the decision to the bridge. A Messages request forwarded with the caller's own Anthropic
credential has no bridge, so `src/server/claude-messages.ts` applies the same rule before it forwards. Compaction turns and hosted tools are exempt.
`tests/server/forced-tool-choice-refusal.test.ts` pins this.
