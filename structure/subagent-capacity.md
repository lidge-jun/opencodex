# Subagent Surface And Capacity

Surface and limit settings are independent of [subagent roster ordering](subagents.md).

## Multi-agent surface selection

`OcxConfig.multiAgentMode` controls the `multi_agent_version` field stamped on catalog entries:

| Mode | Behavior |
| --- | --- |
| `"v1"` | Force ALL entries to `multi_agent_version = "v1"` ??overrides upstream pins (sol/terra included). |
| `"default"` | Respect upstream model pins (sol/terra=v2, luna=v1, others=null ??codex feature flag decides). On sync, stale forced values are cleared and upstream pins restored. |
| `"v2"` | Force ALL entries to `multi_agent_version = "v2"` ??overrides upstream pins (luna included). |
| `"v2-plaintext"` | Select V2 catalog pins for every model, enable the experimental plaintext task compiler, and disable the global override. Explicit opt-in; existing history is not rewritten. |

The override is applied as a final pass in both `buildCatalogEntries` (live `/v1/models` path) and
`mergeCatalogEntriesForSync` (on-disk sync), AFTER all normalization and visibility processing. This
ensures `normalizeRoutedCatalogEntry` (which deletes `multi_agent_version` from routed entries) does
not clobber the forced value.

`src/server/codex-model-list.ts` uses the shared mode resolver before building live rows, including
`v2-plaintext`; retained native priority evidence and read-only catalog discovery remain intact.

`"v2-plaintext"` is a separate explicit opt-in: all catalog rows receive `multi_agent_version = "v2"`, the global feature is disabled, and the existing [plaintext V2 compiler](subagents.md#plaintext-v2-agent-messages) is enabled. The OpenCodex mode literal is never sent as a Codex model pin. Stored `keepNativeChatGptOnV1` and `plaintextV2AgentMessages` preferences are preserved; the former is inactive in this mode. Existing configurations never migrate into it automatically. Existing chats retain native history/session selection: catalog pins affect new chats, but the compiler follows the current setting on subsequent eligible canonical ChatGPT requests, including existing V2 sessions. No stored-history rewrite, ciphertext decryption or deletion of retained copies occurs when the setting changes.

Entering this mode through `PUT /api/v2` requires `plaintextAgentMessagesAcknowledged: true`; re-saving the same mode is idempotent. The CLI requires `--acknowledge-plaintext-agent-messages` for the same transition. The dashboard advertises it only when `supportsPlaintextV2Mode` is true and asks for explicit confirmation of task-text retention before one mode write. GET/PUT expose the derived `plaintextAgentMessagesEnabled` state. Enabling the global V2 override while the mode is selected is rejected before writes. Selecting another mode restores its ordinary policy, without clearing an independently enabled legacy plaintext field. No automatic fallback or provider retry is added.

The redesigned `DashboardMultiAgentControl` in `gui/src/pages/dashboard-overview-head.tsx` receives the capability through `dashboard-overview-sections.tsx`; the Subagents surface uses the same supported-mode list and retains its enabled-plaintext hint inside the setting row. Both keep the existing consent handlers.
The dashboard also displays an already-selected plaintext mode while capability is unconfirmed, without treating a click on that stored value as a new write. A failed plaintext save receipt triggers a same-server readback on Subagents while retaining the original save error. Help and applied-state text distinguish new-session catalog selection from the compiler's subsequent eligible requests in existing V2 sessions.

A forced pass records each row's pre-override value once, in `opencodex_multi_agent_version_origin`
(a string pin, or null for none); repeated forced passes never replace it. Returning to `"default"`
consumes the record. Pristine baseline and native pins still win; the record only decides a native
row the baseline predates, which previously kept the forced stamp because an absent baseline entry
cannot tell a stale forced value from a genuine pin (issue 5636). Rows written before the record
existed keep that non-destructive read.

`getDefaultConfig()` (`src/config/proxy-env.ts`) writes `multiAgentMode: "v1"` explicitly, using the version
constant from `src/config/multi-agent-surface.ts`, so v1 is the install default while a v2
native-to-routed child task is undeliverable ciphertext. The repair and salvage merges in
`src/config/diagnostics.ts` pin `multiAgentMode` and `multiAgentSurfaceAdvisoryVersion` to the stored
document, because spreading the defaults underneath would repair an unrelated missing field
into a surface change its operator never made.
An absent key still means `"default"`, because selecting base deletes the key ??absence cannot be
read as "never configured". An install that predates that change is therefore not rewritten; it is
asked once. `multiAgentSurfaceAdvisoryRequired()` is true while the resolved mode is base or v2 and
the stored `multiAgentSurfaceAdvisoryVersion` is below `MULTI_AGENT_SURFACE_ADVISORY_VERSION`, and
only the operator answering the dashboard notice writes that version.

CLI: `ocx v2 mode v1|default|v2|v2-plaintext` (plaintext entry requires the acknowledgement above) and
`ocx v2 model-mode <model> <v1|v2|v2-plaintext|default>`, where `default` removes the entry. GUI: segmented control on the Models page; per-model entries have no dashboard control. API: `GET/PUT /api/v2`
with the `multiAgentMode` field and the `multiAgentModeByModel` patch.

The `multi_agent_v2` feature flag and the logical maximum thread count are separate from
`multiAgentMode` (`src/codex/features.ts`): the mode decides which surface Codex advertises, while
the flag and thread count decide what the native runtime allows.
Because the global feature has precedence over catalog pins, Codex config injection reconciles it
to disabled whenever persisted OpenCodex mode explicitly selects v1 or v2-plaintext. This includes a fresh install
on a Codex home that had previously enabled v2; external-provider ownership and read-only injection
preflight still prohibit that write. The transition runs inside the same write lock and preimage as
the rest of injection, so a later refusal rolls the flag back with the files.

`keepNativeChatGptOnV1` makes mode `v2` a catalog-driven hybrid: OpenCodex disables the global
`multi_agent_v2` override because codex-rs resolves that override before a model row's explicit
`multi_agent_version`. Native ChatGPT rows then select v1 from the catalog and routed rows select
v2. An explicit attempt to enable the global flag while the hybrid pin is active is rejected.

`multiAgentModeByModel` gives one catalog row its own surface under any mode (#8953). Keys are
catalog slugs, matched exactly or in the raw or encoded spelling `slugEquivalenceKey` relates; values
are `v1`, `v2` and `v2-plaintext`, and a model without an entry follows `multiAgentMode`.
`applyMultiAgentMode` applies the entries after the mode pass through `MultiAgentModeOptions.modelModes`,
so a listed row keeps its pin under the hybrid too, and records the pre-override value like any other
forced stamp. `v2-plaintext` is stamped `v2`. `src/config/multi-agent-surface.ts` owns resolution:
unusable keys or values drop only their own entry on load, while the write paths refuse the candidate.

A `v1` entry is a catalog pin the global override would outrank, so it follows the hybrid's contract.
`multiAgentPinsRequireGlobalV2Disabled` is the shared predicate. Writing a `v1` entry under mode `v1`,
`v2` or `v2-plaintext` disables the override in the same transition, and selecting mode `v2` while one
is stored keeps the surface pin-driven. Under `default` the override is the operator's own setting, and
turning it off would move every unpinned model from v2 to v1, so a `v1` entry is refused while it is
on. Enabling the override while a `v1` entry is stored is rejected. `v2` and `v2-plaintext` entries
never change the override.

A `v2-plaintext` entry requires the same acknowledgement as the mode, once per model. The
[plaintext V2 compiler](subagents.md#plaintext-v2-agent-messages) then follows
`isPlaintextV2AgentMessagesEnabledForModel` for the request's client selector: a model moved to `v1`
or `v2` is not compiled under mode `v2-plaintext`, and one model can opt in under any other mode. The
legacy `plaintextV2AgentMessages` field still covers every model. `isPlaintextV2AgentMessagesEnabled`
remains the install-wide answer that scopes replay and raises the startup warning. Effort caps stay off
under mode `v1` only while no entry selects v2. A Remote Link Child takes the pins from its Home's
catalog; like the hybrid, it does not receive the entries in the Home settings document.
tests/codex-integration/multi-agent-mode-by-model.test.ts, tests/cli/cli-v2-model-mode.test.ts and
the per-model case in tests/server/plaintext-v2-agent-messages-server.test.ts cover these rules.

### Concurrent child limit

The Models page's Model settings panel exposes one subagent limit control in v1, base, v2 and v2-plaintext,
including hybrid mode with the global `multi_agent_v2` flag disabled. Its displayed value counts
children only. Surface selection and capacity are independent; raising the cap neither spawns
children automatically nor guarantees faster execution.

`GET/PUT /api/v2` retains its existing `maxConcurrentThreadsPerSession` units: with `enabled: false`, N means N
children; with `enabled: true`, N+1 includes the primary thread. The GUI subtracts one for display
and adds one on save only when that global flag is enabled. Catalog-selected v2 in hybrid mode,
`v2-plaintext`, or per-model v2 pins does not change those API units. A stored V2 total of 1 displays
zero children in both the selector and folded summary; new child-limit edits still require at least 1.
Both the child input and converted API value must be safe integers. PUT rejects unsafe API limits with
400 before toggles or configuration writes. An unset limit leaves the default to the native runtime.
New sessions consume limit changes; a long-running App host may need a normal restart.

`src/codex/features.ts` reads and writes the canonical `[agents].max_concurrent_threads_per_session`
child limit, falling back to the legacy `max_threads` alias. Equal-valued aliases normalize to
the canonical key on write; conflicting aliases refuse a write unless an explicit replacement
limit resolves them. Unsupported or unsafe writes refuse before mutation. With the global v2
flag disabled:
- When no catalog pin selects v2 (pure `v1` or `default` with no per-model `v2`/`v2-plaintext` pins),
  a limit edit updates `[agents].max_concurrent_threads_per_session = N` and removes any stale
  `features.multi_agent_v2.max_concurrent_threads_per_session` key without enabling the flag.
- When catalog pins select v2 (`multiAgentPinsSelectV2`: `v2-plaintext`, hybrid `v2`, `v2` with
  per-model `v1` pins, or per-model `v2`/`v2-plaintext` pins), `transitionMultiAgentV2(..., { mirrorV2Limit: true })`
  atomically dual-writes `[agents].max_concurrent_threads_per_session = N` and
  `[features.multi_agent_v2]` (`enabled = false`, `max_concurrent_threads_per_session = N + 1`) so
  V2 sessions started via catalog pins honor the configured cap without enabling the global override.
  Mode or per-model-pin transitions that cross `multiAgentPinsSelectV2` mirror an existing limit on
  entry and remove the mirrored V2 key on exit; unset limits remove both keys without leaving an empty
  `[features.multi_agent_v2]` table.
- When all sessions are pinned to V2 (`multiAgentPinsAllV2`: `v2-plaintext` with no `v1` model pins)
  and the global flag is off, `getLogicalMaxThreads(..., { preferV2Only: true })` reads the effective
  `[features.multi_agent_v2].max_concurrent_threads_per_session` key translated back to child units
  (or `null` when absent, even if a stale `[agents]` key exists).
These rules establish configuration consistency; they do not attest the effective capacity of a running
native or routed session.
Reads of `[agents]` and `[features.multi_agent_v2]` accept LF and CRLF files, including table
headers with trailing comments.
CLI and dashboard global-v2 conflict warnings name both supported agents keys.
