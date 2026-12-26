# Forced tool choice on Claude

`src/protocols/forced-tool-choice.ts` owns the rule for a forced `tool_choice` on a Claude model listed by
`rejectsForcedToolChoice` (`src/adapters/anthropic-model-contract.ts`): refuse by default, `auto` for OpenCode 1.x,
and `protocols.forcedToolChoice` wins over both. The User-Agent reaches nothing but this rule.
`src/server/responses/mandatory-tool-choice.ts` applies it after the route and wire settle and before any send, so a
refusal records no attempt, cooldown, health or spend. Combo and policy candidates carry the refusal as a local skip
that names the model; the client gets the 400 only when no candidate can honor the choice. The Anthropic adapter still
sends `auto`, and the trace reason says why the request was allowed through. The native Messages lane declines a refused choice with
`forced-tool-choice`, so the bridge answers. For `auto` it stays native and replaces the choice there, because the bridge
would drop Anthropic-defined tools such as `bash`. When a named choice becomes `auto`, only that tool is offered.
The native route filters the initial list and system-message tool changes together. It keeps the selected tool's
definition changes, removals and references in order, preserving text and history. An `any` choice keeps the full list.
For a caller-forward Messages continuation, the server may hold earlier declarations. Before a named choice
would change to `auto`, ask for a stateless resend with `thread_unsupported_request`. Record the refusal
as `blocked` with the reason `forced-tool-choice` and no upstream attempt. For thread creation, require the
same resend only if the conversion drops a top-level tool or an inline tool change. Otherwise the stored
catalog remains complete for future turns.
The ingress judges the original Messages body and passes
the answer on, because translation drops those tools. An encrypted agent task is not recovered for a choice that will be refused. A Messages request forwarded with the caller's own Anthropic
credential has no bridge, so `src/server/claude-messages.ts` applies the same rule before it forwards. Compaction turns and hosted tools are exempt, and a namespace entry is a group, so its own name never matches a selector.
`tests/server/forced-tool-choice-refusal.test.ts` pins this.
