# Antigravity CLI (ACP)

The `agy-acp` adapter (`src/adapters/agy-acp/`) drives the official Antigravity CLI over the Agent Client
Protocol. Sessions, resume, prompts, usage mapping and process cleanup are described in the
[adapter registry](../adapters/registry.md). This document covers who may use the provider and which local tools the
CLI keeps.

## Use policy

Every request that authentication and admission accept and whose route resolves to the provider may run. That includes
subagent and spawned-thread turns, Codex memory turns, automatic compaction, combo members, a combo's internal decision
call, subagent fallback, hub-linked clients and other remote connections. Each request spends the quota of the Google
account behind the CLI, so the provider is meant for one person's own clients.

An operator opts out per row with `restrictToLocalInteractive: true` (`src/types/provider.ts`). The process variable
`OCX_AGY_ACP_DELEGATION` overrides the row in both directions: `0` restricts and an inherited `1` allows. Any other value
leaves the decision to the row. `src/adapters/agy-acp/delegation.ts` reads it once at module load. Bun has loaded project
settings by then, so a `1` counts only when the operating system environment confirms it. A `0` counts from either source,
because restricting is always safe. The Node launcher (`bin/ocx.mjs`) forwards only an exact `0` or `1`, and
`src/cli/agy-delegation-env.ts` pins the result, or removes the variable, before a detached start inherits the environment.

`agyAcpPolicyRefusal` (`src/adapters/agy-acp/policy.ts`) decides a restricted request:

- It refuses subagent turns (`x-codex-parent-thread-id`), turns Codex labels as spawned threads (`isThreadSpawnRequest`),
  as its memory pipeline (`detectMemoryModelPhase`, `x-openai-subagent: memory_consolidation`,
  `x-openai-memgen-request`) or as automatic compaction (`request_kind: "compaction"` with `trigger: "auto"`), combo
  members, a combo's internal decision call (`IncomingMeta.internalDecisionCall`) and routes chosen by subagent fallback
  (`IncomingMeta.subagentFallback`) with `agy_acp_interactive_only`. Manual compaction runs.
- It refuses requests classified as remote with `agy_acp_local_only`. Locality uses the observed connection and
  recognized forwarding headers (`src/lib/request-peer-scope.ts`, recorded per HTTP request and per WebSocket).
  Declared `dashboardTrustedProxy` peers are remote on the public listener only. A loopback relay that carries no
  recognized forwarding headers can appear local.
- Chat Completions and routed Compact classify the original HTTP headers and body before bridging them to Responses, and
  Responses classifies its own headers at ingress. The result travels as a typed flag, independent of the upstream header
  allowlist.
- A spawn label in a WebSocket frame body is sufficient. Explicit user-turn metadata there supersedes a stale spawn label
  from the upgrade, but a connection labeled `collab_spawn` still refuses every frame. An HTTP memory label in the header
  is sufficient even when the body metadata is malformed. For WebSocket memory turns the frame's metadata decides.

`src/server/responses/agy-acp-preflight.ts` answers a refused turn with a 403 before sidecars run, and `runTurn` repeats
the check before any probe or spawn. Direct unattended Compact turns are refused before reasoning retention can write an
archive. In a combo the preflight refusal excludes the candidate without counting an attempted send. Mistral Vibe shares
the classifier and keeps [its own policy](mistral-vibe-acp.md#use-policy-and-no-fallback).

The saved opt-out also closes the provider to configuration (`src/config/schema/agy-acp-references.ts`): a restricted row
cannot be a combo target, a combo's `decisionModel`, a subagent fallback, the managed subagent default, an automatic
compaction target, a `memoryModels` phase or the `shadowCallIntercept` target. That includes matches through built-in
aliases, a model alias template or the default provider. Canonical OpenAI routing keeps precedence for bare native OpenAI
IDs. Candidate writes reject those selectors. Disk loads repair them (`src/config/load-degrade.ts`) and salvage drops a combo
that names the row. The process override never affects configuration, so a temporary variable cannot drop saved selectors.
`src/server/management/provider-agy-acp-fields.ts` owns the PATCH fields, refuses to turn the opt-out on while a combo or
automatic selector still names the row, and keeps the setting when an unrelated save omits it.

## Built-in tools

Model routing only captures the client's tools. The adapter therefore passes `restrictLocalBuiltins` as a constant, and
every `session/new` and `session/resume` disables `AGY_CLIENT_TOOL_DISABLED_BUILTINS` (`src/adapters/agy-acp/acp.ts`): the
CLI's file, command and subagent tools. Neither the row, the process override nor a request without client tools changes
this. Explicit [task delegation](../agy-delegation.md) builds its own frames and keeps the CLI's tools.

Tests: `tests/adapters/agy-acp-policy.test.ts`, `tests/config/agy-acp-config.test.ts`,
`tests/routing/agy-acp-routing-policy.test.ts`, `tests/server/server-agy-acp.test.ts` and
`tests/server/server-agy-acp-delegation.test.ts`.
