# Anthropic image-context recovery

The provider-level `anthropicImageContextRecovery` flag is off by default.
Disabled or omitted, it preserves the existing normalization, image guard,
and tighter-image 413 retry. Ordinary Codex compaction follows the
[compaction contract](../transports/responses-failover.md#compaction-routing-overrides).

On the opt-in route, `src/server/responses/adapter-dispatch.ts`,
`src/images/loop.ts`, and `src/web-search/loop.ts` may replace a physical
upstream size refusal with a single image-context recovery.
The shared replay veto prevents recovery from starting on a terminal refusal.
A terminal refusal from the summary is delivered without sending the smaller request.
`src/server/responses/anthropic-image-context.ts` finds an older image-bearing
prefix on a complete user-turn boundary. Open tool calls stay with their results.
The same pairing requirement applies when an [Advisor retry window](../advisor.md#state)
is active during search: replay retains the original assistant blocks and supplies a result
for each tool use, including a withdrawn Advisor call.
The newest image remains in the retained context. A cut that covers developer
or system messages is refused. The separate system prompt stays verbatim.

`src/server/responses/request-transport.ts` binds recovery to the still-current
selection and the exact credential and Messages URL of the refused physical
send. The transport checks both again after pacing and plugin rewrites.
`src/adapters/anthropic.ts` rejects a build carrying compacted history for a
different continuation owner.

On the translated Messages lane, `src/adapters/anthropic.ts` appends declared Anthropic server
tools (web search, web fetch, Advisor) without the caller's `cache_control` and `defer_loading`.
The lane forwards no tool-search tool (the Responses body has no slot for it), so a deferred
declaration could never be loaded, and it sends every tool eagerly. Its own prompt-caching
breakpoint lands on the last tool, which is often the appended Advisor; Anthropic rejects
`cache_control` on a deferred tool with a 400. When caching applies (`cacheRetention` is not
`none` and the messages carry no external breakpoint), that Advisor carries the adapter's
breakpoint, 1h under first-party default retention
(`tests/claude-integration/claude-translated-advisor-tool.test.ts`). Native passthrough
keeps the caller's declarations, and `src/adapters/anthropic/cache-retention.ts` only adds the 1h
TTL to its unpinned breakpoints.

Fast serialization for the official Messages endpoint records destination evidence for the
[renamed-route pricing rule](../pricing.md#anthropic-fast-on-renamed-routes).

`src/server/responses/image-context-recovery.ts` releases the refused body before
the same owner's recovery sends acquire pacing. It allows one billable summary
with tools and reasoning disabled and one smaller resend. The summary's wire
output cap is at most 1,024 tokens and at most the refused request's wire cap.
First-party Opus 5.5 and later skips its adaptive-thinking default on the summary only.
Both legs share the original send, translation, and cancellation limits. Cancellation
while retaining the refusal takes the client-cancellation path. Live search and media
iterations feed the SSE stall watchdog while recovery is pending.
Under an enforced spend ceiling, direct recovery reserves each leg against
the original spend scopes before physical dispatch. The refused send, summary, resend, and any
continuation on the recovered history each settle their own reported usage, including HTTP
failures, under the [spend contract](../transports/responses-spend.md).
A denied reservation
returns the original 413. Sidecar recovery under enforced spend requires
authoritative accounting for earlier sends. The proxy accepts only a bounded,
completed text summary, and a second 413 ends recovery. Replay vetoes on the original response, summary, or resend remain terminal: a successful summary still settles observed usage but cannot authorize a resend, and a failed summary with a recognized replay-refusal code keeps that fixed refusal instead of reverting to the earlier 413. Internal summary text is not returned as the requested answer.
Recovered history is scoped to the running request. The feature starts no
background cache renewal and records no request-origin data.
