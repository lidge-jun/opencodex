# Antigravity CLI (ACP)

The `agy-acp` adapter (`src/adapters/agy-acp/`) drives the official Antigravity CLI over the Agent Client
Protocol. Sessions, resume, prompts, usage mapping and process cleanup are described in the
[adapter registry](../adapters/registry.md). This document covers who may use the provider, which local tools the CLI
keeps, how account quota is read and which account serves a turn.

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

## Account quota

`src/providers/quota-unified/types.ts` defines `UnifiedAccountQuota`, one account's remaining quota in a shape any provider
can fill: a closed status (`ok`, `needs_login`, `not_eligible`, `unavailable`, `error`), a source, and groups of models
that share buckets with a window, a remaining fraction from 0 to 1 and a reset time. It carries fixed detail codes and
never provider text.

`src/adapters/agy-acp/usage.ts` fills it from the official CLI:

- The command is `agy usage --json`. A named account adds `--gemini_dir <dir> --app_data_dir antigravity-cli` before the
  subcommand, because top-level `agy` ignores `GEMINI_HOME`, and forces file token storage, as its turns do. The default
  account uses the CLI's own storage choice unless the operator explicitly selects file storage for it.
- CLI 1.5.20 or newer is required. The offline `agy help` output decides whether the `usage` and `login` subcommands exist, so an older
  CLI never receives an unknown word as a prompt. Without the `usage` subcommand the probe runs `agy -p /usage`.
- When `usage` succeeds on CLI 1.5.28 or newer and `agy help` lists `login`, the probe also runs `agy [--gemini_dir <dir> --app_data_dir antigravity-cli] login --status`
  (0-turn, best-effort, never reads token files) to extract the signed-in email (`accountLabel`, projected through `privacy.maskEmails` at read time)
  and optional plan tier (`planLabel`, omitting `"Google OAuth"` and any value containing `@` so raw emails never bypass masking). A failed or unrecognized
  `login --status` reply never downgrades a valid quota reading and does not carry stale email/plan across a refresh.
- A reading counts only when the command exits zero, names itself `usage` and reports `num_turns: 0`. Error text is matched
  against fixed sign-in and eligibility patterns and dropped.
- A probe has a 30 second deadline, a private workspace, the scoped network environment and a confirmed process-tree reap.
  An unconfirmed cleanup keeps the workspace. On Windows a probe that exited by itself keeps its answer without a tree
  confirmation, because taskkill can only address a live leader.
- A reading is reused for 60 seconds. Requests for the same login, binary and proxy route share one probe, and one login is
  never probed twice at once. A failed attempt keeps the last reading, marked stale, for up to 30 minutes. A sign-out
  clears it. A replaced login or binary invalidates it.
- `quotaPolling: false` on the row stops automatic probes. Only an explicit refresh reads then.

`GET /api/antigravity-acp/accounts` (`src/server/management/agy-account-routes.ts`) returns `accounts`, each with its `quota`.
It waits at most three seconds for a first reading and then answers `checking`. `?refresh=1` waits for new readings.
`?provider=<name>` picks the provider row whose strategy, proxy and polling settings apply, because several rows can use this
adapter. Without it the canonical row answers. The
route stays limited to a local dashboard or admin-token caller. `GET /api/provider-quotas` carries the selected account's
windows through `src/providers/quota/agy-acp.ts`. They are display-only, and a signed-out account removes the row.

## Account pool

The accounts are the CLI's default login and every signed-in named profile (`src/adapters/agy-acp/profiles.ts`; named
profiles are POSIX only). `src/providers/account-pool/selector.ts` chooses one per request. It is pure, so another provider
with several accounts can use the same rules. `accountPoolStrategy` on the row names the strategy:

| Strategy | Choice |
| --- | --- |
| `sticky-cache` (default) | The account in use, which starts as the selected one. It moves only when that account is out of quota, and stays on the new one, so the prompt cache is kept. |
| `round-robin` | The next account in list order for each new conversation. |
| `least-used` | The account with the most quota left in its tightest window for each new conversation. An unread account ranks last. |
| `pinned` | The selected account only. |

Under `round-robin` and `least-used`, a conversation whose session is retained stays on the account that owns it. An account is
skipped when a window of the model's group is empty, when it is cooling down after a quota refusal, or when it is signed out
or not eligible. Gemini models and third-party models are separate groups with separate quotas, so the account in use,
the rotation position and cooldowns are kept per group. List order breaks ties. A window past its reset time counts as
refilled, and a signed-out answer, from a reading or from a turn, is trusted for five minutes. With one account, or `pinned`, there is nothing to switch
to, so readings do not block the turn and the CLI answers for the account itself.

`src/adapters/agy-acp/pool.ts` keeps this state in process memory and reads quota from the cache only. A missing or old
reading is fetched in the background, so a choice never delays a turn. Selecting an account again starts the sticky state
over and drops its cooldowns and signed-out mark. A quota refusal starts a cooldown until the reset time the CLI or the last
reading reports, or for five minutes. A served turn ends it. A newer reading that shows quota left cuts it to five minutes
from the refusal, because the CLI can refuse a model while its windows still have quota.

`src/adapters/agy-acp/failover.ts` moves a turn that hits `agy_acp_quota_exhausted` or `agy_login_required` to another
account while the client has seen no text, reasoning or tool call. A quota or sign-in refusal excludes that account for this request.
The selector admits up to six distinct accounts and the request budget may stop it earlier.
An account refused before its prompt consumes no send. The first physical prompt counts as the initial send,
even if another account already refused during setup. A prompt on another account counts as credential recovery
only after an earlier physical prompt was sent. It is logged as `rate-limit-429` or, after sign-in refusal alone,
`oauth-401`. When no account is left the client gets the last 429, or the sign-in error when there was none.
A refusal after visible output ends the turn and is only recorded. Model discovery and the provider quota row
keep using the selected account.

A prompt RPC reporting a transient transport drop or a 503 overload before output can retry on the same login,
up to three sends including the first. Each prompt reserves and consumes the same request budget.
An early child exit alone gives no such permission.

The default child inherits the CLI home. Named children use private profile directories.
`src/adapters/agy-acp/profiles.ts` fingerprints the credential file generation using the device, inode, timestamps
and size alongside the account identity and login marker. It reads metadata only.
`OPENCODEX_AGY_DEFAULT_FILE_STORAGE=1` selects file storage for default login, discovery, quota probes and
turns by setting `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` on the child. Only in this mode does the default
credential file at `~/.gemini/antigravity-cli/antigravity-oauth-token` establish a prompt generation. Otherwise
the CLI can use a keychain even when a file exists. A fresh turn can still run. Without a verifiable generation
OpenCodex declines automatic same-login retry and does not retain the session. For the default account,
a bounded set of 30-minute conversation digests can still guide round-robin and least-used routing.
They are scoped to the admitted owner, model, system prompt, selection and account revision. A matching
text or tool follow-up starts a new session with full history and goes through normal quota and eligibility
checks. A changed credential generation stops a pending send or retry.

Quota refusals, sign-out and successful turns use a separate account identity captured at selection. A CLI
credential refresh preserves that identity, so a refusal still sets the cooldown and a success still clears it.
A new sign-in invalidates the original account identity and late results cannot update the new login.

The D12 harness writes a synthetic default login into the isolated home before each simulated ACP proxy
starts (`native/ocx-e2e/cases/pool/proxy.ts`), so its cases also run without the test launcher. With
`OCX_REQUIRE_NETNS=1`, a failed namespace probe fails the suite. Otherwise the cases skip when
isolation is unavailable, including on CI runners that restrict unprivileged namespaces.

An owned tool turn with a verified login and HTTP MCP support uses the [parked bridge](acp-parked-tools.md).
The bridge returns tool results to the waiting prompt on the same account. Disabling `parked-mcp` or using
an agent without HTTP MCP selects the capture bridge. Both leave `search_web` enabled.
The adapter can retry a transient startup failure once after 1.5 seconds, before any physical send, with a
current login, a live request and available send budget. A repeated startup drop returns HTTP 503 with
`Retry-After: 3`. A settled Chat route admits inline user audio. The adapter forwards it only when the
agent advertises audio in its prompt capabilities and otherwise returns HTTP 400 before dispatch.

The capture bridge cancels the open prompt before handing off tools. For a retained tool turn,
`src/adapters/agy-acp/tool-wait.ts` checks the full batch before claim and collapses identical duplicates
by call ID. Without a retained turn the supplied results pass through unchanged. A partial or conflicting
batch leaves the session available. For a matching continuation the pool may waive only the original login's
cooldown. Sign-out, ineligibility and empty quota windows still apply. Account choice captures the login and
manual selection revision before preparation. A changed selection disables the preference. A changed login
before launch or prompt dispatch ends the attempt without retry. After a fresh quota refusal the next account
receives full history. At handoff the tool child gets the shared 150-second park bound. A positive decimal
`OPENCODEX_AGY_TOOL_WAIT_MS` can shorten it. Missing, invalid or larger values use the default.
Expiry releases the live process while keeping the session for a cold resume.

On Linux, `src/adapters/agy-acp/descendants.ts` also checks descendants during group teardown of a model turn.
It binds helpers outside the original group by pidfd while it can verify the entire chain to the proxy.
Unconfirmed cleanup of an observed helper retains the workspace. This cannot discover an orphan already
reparented before observation. The real-process test tests/e2e-style/parity-pool-d12.test.ts checks the
supervisor's independent subreaper report, including any cleanup the supervisor had to perform.

`GET /api/antigravity-acp/accounts` adds `strategy`, the accounts in `current` use and each account's `cooldownUntil`.
`ocx account agy status` prints this report, including an open or unfinished sign-in.

## Signing in again

An existing account signs in again under its own label, so its place in the pool, its selection and its CLI data stay.
`src/adapters/agy-acp/relogin.ts` owns the steps, `ocx account agy login <name|default>` runs them and the dashboard opens that
command in Terminal with the proxy’s explicit default storage choice, including CLI-managed storage.
The command exits 4 for an account that does not exist and 5 while another sign-in for it is open:

- A named account signs in to a new private directory with `agy acp --login`. After the CLI succeeds, OpenCodex
  stages a marker, renames the new credential over the live file and then publishes the marker. The default
  CLI changes its own storage directly, so its marker is staged before login starts. Even a failure or
  cancellation can leave a changed credential, so the default revision advances on every CLI exit. A failed default attempt publishes a
  nonempty marker so the dashboard can distinguish it from a completed sign-in with an empty marker. A staged
  marker makes the previous identity unavailable. If publication fails, the marker stays pending until a later
  sign-in publishes a new revision. No old cooldowns or sessions carry over.
- One private ticket per label, `.relogin-<name>` in the profile directory, admits a single sign-in. The dashboard reserves it
  for one minute before Terminal opens. The command records its own process, and for default login also the CLI
  writer's PID, creation identity when available and PID scope. Each process holds the label independently.
  A live process in the recorded PID scope keeps its hold until exit. When a process cannot be verified,
  its hold expires one hour after the sign-in started.
  While the ticket says `starting`, a shell waits on a private pipe. The wrapper records the PID before
  allowing the shell to exec the CLI. An earlier wrapper death closes the pipe without launching the CLI,
  so normal wrapper liveness and timeout rules apply. Cancelling a default login flags its ticket while
  either process still holds the label. Expiry allows a new login but leaves the pending marker in place
  until a new revision is published. Cancelling a named login or removing it deletes its ticket. The ticket's id names the temporary directory, so clearing the ticket of a killed sign-in
  also removes the credential it left (`src/adapters/agy-acp/relogin-ticket.ts`).
- Every completed sign-in rewrites a marker file that is part of the account's login identity. Readings, cooldowns and
  signed-out marks of the old login no longer apply, model discovery runs again, and a kept CLI process is not continued.
  A turn that started on the old login and is refused after the change records nothing about the new one.

`POST /api/antigravity-acp/accounts` with `action: "relogin"` answers 202 and the list, 409 `relogin_running` while one is open,
404 for a label that does not exist, and 403 or 503 `terminal_unavailable` when no Terminal can open. `action: "cancel_relogin"`
stops waiting. Each listed account carries `relogin` as `running` or, after a sign-in the dashboard started did not finish,
`failed` for ten minutes or until the next one. When a listed account gets a new login, from the dashboard or the command line,
the next list reads its quota, email and plan once, also with `quotaPolling: false`.

The CLI can delete a credential it finds revoked. Such an account stays listed as signed out, because the list holds every
private profile with CLI data. The pool uses signed-in accounts only.

## Dashboard

`gui/src/components/provider-workspace/AgyAccounts.tsx` is the provider's Accounts tab in the dashboard.
`agy-account-view.ts` beside it derives each card's state from that response. A signed-out or not eligible account
wins over a cooldown, and an account without a reading, or with no quota left in any model group, is never shown as active. **Use this account** is hidden for an account
that cannot serve, and while the strategy lets each conversation choose. **Refresh** sends `?refresh=1`. The strategy and the two
switches in `AgyProviderSettings.tsx` (`restrictToLocalInteractive`, `quotaPolling`) are saved by `PATCH /api/providers` as
one field each, outside the settings draft.

`AcpAccountCard.tsx` is the card for any provider that signs in through its own local CLI. A provider passes `onRelogin(label)`
to give every account a **Re-login** button, which leads on a signed-out account. The card keeps the button busy until the
callback settles and while the account reports `relogin: "running"`, offers **Cancel** when `onCancelRelogin` is set, keeps
keyboard focus, and shows a sign-in that did not finish on the card itself. Where the dashboard cannot open Terminal,
`reloginHelp` shows the command instead.

A nickname is optional when an account is added. `nextProfileName` in `src/adapters/agy-acp/profiles.ts` picks the first free
`account-N` from 2, and the route holds a generated name for ten minutes so two open sign-ins cannot claim the same one. A card
shows `accountLabel` (the email reported by `agy login --status`, following `privacy.maskEmails`) first with its optional `planLabel` badge, falling back to the nickname when unavailable; OpenCodex never reads the CLI's token files.

Tests: gui/tests/agy-accounts-panel.test.tsx, gui/tests/acp-account-relogin.test.tsx, tests/adapters/agy-acp-relogin.test.ts,
tests/server/agy-account-relogin-route.test.ts, tests/providers/provider-account-pool-selector.test.ts with `tests/fixtures/acp-parity/account-pool-cases.json`,
tests/adapters/agy-acp-account-pool.test.ts, tests/adapters/agy-acp-usage.test.ts with `tests/fixtures/acp-parity/agy-usage-cases.json`,
tests/providers/provider-agy-acp-quota.test.ts, tests/adapters/agy-acp-policy.test.ts, tests/config/agy-acp-config.test.ts,
tests/routing/agy-acp-routing-policy.test.ts, tests/server/agy-account-quota-route.test.ts,
tests/server/server-agy-acp.test.ts and tests/server/server-agy-acp-delegation.test.ts.
