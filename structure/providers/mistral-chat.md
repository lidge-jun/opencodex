# Canonical Mistral Chat wire policy

`src/adapters/openai-chat/destination-policy.ts` uses `isCanonicalMistralChat` for key-auth
`https://api.mistral.ai/v1` destinations, including custom provider names. Both Chat builders rename
`max_completion_tokens` to `max_tokens` without overwriting an existing non-null limit, and omit `user`, `store`,
`thinking`, `include_reasoning`, `reasoning` and `top_k`. The same projection drops `reasoning_content` from
every message in the history before egress: reasoning-capable Chat clients replay the field their responses
carried (#8420), and Mistral's strict Chat schema rejects it with HTTP 422. Caller history is never
mutated: when a message carries a stripped field the projection swaps in a copied array holding
stripped copies of just those messages. Native passthrough applies its reasoning-replay plan after this projection, so `planNativeChatReasoningReplay` (`src/adapters/openai-chat/reasoning-replay.ts`) returns the no-op plan for these destinations; an operator `preserveReasoningContentModels` entry cannot restore the field. Native effort follows the declared model ladder
using the shared at-or-below resolver: DeepSeek/GLM `medium` becomes `low`, supported rungs and `none`
remain, and an operator ladder wins. Other destinations retain native caller controls. The Mistral
registry seeds `foldDeveloperRoleToSystem: true`; explicit false still wins.

`src/adapters/openai-chat/native-content.ts` reuses `chatContentEvents` for native JSON messages and SSE
deltas, including a JSON upstream answered as SSE or an SSE upstream collected as JSON. Typed text joins
into string `content`, and typed thinking joins `reasoning_content`; arrays never reach native clients.
Other choice fields, tool calls and usage survive. Unsupported blocks fail through the existing upstream
error policy. Tests: `tests/adapters/openai/openai-chat-mistral-policy.test.ts` and
`tests/responses/chat-native-mistral-content.test.ts`.

The paired budget and subscription probes in `src/providers/quota/vendor-probes-key.ts` produce
display-only API and Vibe budgets, including for per-key quota selection in `src/providers/key-failover.ts`.
Measured windows keep stable API and Vibe labels for reset identity and carry amounts and the
allow-listed plan separately as display text; neither contributes to inference eligibility.
Either endpoint's terminal denial invalidates earlier readings even if the other request fails;
transient failures leave the quota unavailable and retain only bounded last-good display data.
`tests/providers/mistral-budget-quota.test.ts` covers both probe and key-selection behavior.

The Mistral registry preset (`src/providers/registry/entries-extended.ts`) declares `modelReasoningEfforts`
for `zai-glm-5-3`, `zai-glm-5-3-flash`, `zai-glm-5-4` (`low`, `high`, `max`), `mistral-large-4`,
`mistral-large-4-0` (`low`, `medium`, `high`), and `deepseek-v4-1-flash-1017` (`low`, `high`, `xhigh`, `max`);
`zai-glm-5-4` retains native vision support rather than being restricted in `modelInputModalities`.
`tests/providers/mistral-reasoning-efforts.test.ts` pins those ladders and wire clamping.

`src/providers/mistral-key-scope-refusal.ts` recognizes canonical Mistral Chat (`isCanonicalMistralChat`)
HTTP 403 bodies matching `Model <id> is not available for API key with scope APIKeyScope.<scope>`
(bounded length, rejecting authentication envelopes and unrelated 403s). Such a refusal is a per-model
key-scope policy on a valid credential — never an account ban or global credential failure — so it never
triggers `accountAutoPause` or global key cooldowns. In a multi-key `apiKeyPool`,
`rotateProviderTransportOnMistralKeyScope` (`src/providers/key-failover.ts`) performs a bounded,
request-local hop (`requestLocal: true` in `src/providers/api-key-selection.ts`, fenced on
`apiKeySelectionRevision`) across remaining enabled, non-cooling keys on both Responses
(`src/server/responses/adapter-dispatch.ts`) and native Chat (`src/server/chat-native.ts`) without
replacing the saved active key, keeping Vibe-scoped keys warm for Vibe models. Both lanes retain
the request's attempted keys across a subsequent 401 or 429. The rejected sibling receives its
normal cooldown, and any further hop stays within the existing replay and send limits. A static
pool stops when the persisted provider or selection can no longer be confirmed. If a queued key
enters cooldown, both lanes keep the attempted-key exclusions and reacquire pacing for an
eligible sibling. If no sibling remains before a replacement send, the bounded prior refusal
supplies the final status, error details and retry advice. Cancellation, selection changes and
failures after physical dispatch retain their own outcomes. For a terminal scope denial,
`mistralKeyScopeRefusalResponse` returns HTTP 403 with secret-free scope guidance and stamps
`causeHint: "policy-refusal"` rather than `credential-rejected`.
`tests/providers/mistral-key-scope-refusal.test.ts` covers parsing, host guards, auto-pause exclusion,
request-local pool rotation, and terminal 403 responses across both lanes.
