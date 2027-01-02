# Account Quota Snapshots

`src/codex/quota-persistence.ts` and `src/providers/account-quota-disk.ts` persist last-known account
quotas for restart recovery. The Codex snapshot also carries bounded observation history
and separately identity-bound main-policy evidence; provider snapshots include Kiro's
identity-bound exhaustion verdicts. Their existing hydration and expiry rules govern readers.
The [opt-in activation worker](providers/openai-tiers.md#public-provider-contract) peeks at the newest
two added-account observations without pruning history. It requires the current identity and generation
and does not change displayed usage, credit policy or the main account's evidence.
The worker reserves an early start by quota-history identity and window in the config
mutation transaction before sending. A stale writer that drops the JSON hold cannot
repeat an early start. The lock verifies the observer's history identity before advancing
the deadline. If SQLite refuses the claim, recovery reacquires the lock and reverts
only unchanged, unclaimed windows for the same owner. A committed claim survives a
lost acknowledgement. Ordinary due windows remain independent of this extra check.
After a confirmed refusal, the worker can restore a deadline even when an older
writer removed the JSON hold. The owner, window, active SQLite expiry, saved
deadline and prior completion must still match. The SQLite claim still prevents
another early start. An uncertain response never releases the reservation.
A successful response can recover an unchanged reservation after a legacy save
using the same owner, original marker, exact deadline and live claim. Failed
account reads preserve pending receipts and future boundaries. The final
admission checks unexpired reservations again even when a previous disk
update was busy. A confirmed refusal with a failed settings write can
retry that edit during a later sweep in the same process. No additional
model call is made for the edit. A new generation's running-window
header replaces the stale deadline across sweeps. Older schedulers do not
check claims and may still prefer an earlier cached reset.
Pool completion markers, their cached copies and pending writes follow the
quota-history identity through token refresh. A replacement login cannot inherit
those writes. A token change during preparation invalidates idle evidence. A
separately due window may still run on the new token after checking current
activity, account eligibility and spending consent again.
Fresh evidence that the current credential has no short window suspends its saved
five-hour deadline without erasing it or blocking weekly activation. A copied pool
display flag, expired evidence or an observation from another owner cannot do this.
Codex reset timestamps retain their seconds-or-milliseconds representation only when normalization
lands inside JavaScript Date's supported range. Ingestion and hydration discard an unrepresentable
reset as unknown while preserving the associated percentage and policy decision.
For a measured weekly or monthly update, the legacy quota writer keeps an omitted reset and clears an explicitly invalid reset.
[Advisory quota](providers/jev-decision.md#loaded-advisory-quota) orders Codex windows by their own
observation times. A Team balance lookup can enrich credits without advancing a WHAM window's clock.
Accepted Anthropic usage probes schedule a snapshot even when they only retire the monthly fallback.
The v1 snapshot stores Anthropic credential ownership in `anthropicCredentialKeys`, alongside
`rows`. Older readers can still project those quota rows into account responses.
Hydration of an older Anthropic row with both plan and monthly meters drops the monthly fallback even if the plan meters have expired.
When Business or Enterprise WHAM reports a group-based individual spending limit without
ordinary rate-limit windows, a finite usage percentage from 0 to 100 supplies the monthly
primary tuple. A reached control supplies 100% only when its percentage is absent or null.
A present invalid percentage leaves the display tuple unset so a merge can carry the prior
reading forward, and rejects the response as trusted policy and history evidence.
The [spendable credit snapshot](providers/openai-tiers.md#spendable-codex-credits)
and the [account DTO](providers/openai-accounts.md#display-only-codex-credits) use the same
WHAM credit normalization for these limits.
Meta Muse rows carry a private account and credential incarnation digest and hydrate for any matching usable account, independently of the active selection; a cold routing lookup hydrates them passively, and legacy unbound rows are ignored. Selection revisions fence in-flight publication, not retained observations or reset baselines. Managed credential replacement changes the incarnation even if the old credential is later restored. The digest is excluded from quota responses.

Muse key-mint quota probes serialize by account: a caller with a replacement credential cannot join the old owner's result or start a parallel mint. A later attempt remains subject to the account's success spacing and failure backoff.

## Codex short-window coverage

An accepted WHAM observation can retain positive short-window absence alongside its quota.
Main evidence is process-local and bound to the observed Main credential generation; a replacement
or disk hydration without a new WHAM observation makes coverage unknown. Pool evidence travels with the credential publication identity and original WHAM timestamp. A live
pool response header without a short-window reading can update usage without replacing or renewing
that evidence. A declared short window or a new WHAM observation with unknown topology drops the
proof. Old snapshots without proof or a matching identity do not reduce expected coverage.
Ordinary pool reads and background priming use the older of the usage and current topology
observations for the existing five-minute probe interval. Headers cannot postpone WHAM renewal.
When an empty WHAM answer retracts absence evidence, a topology read stays owed. Its time is saved as
`poolTopologyUnknownAt` beside the pool snapshots. Only a WHAM read that reports a window settles it. A saved
time that is invalid or in the future means the read is due now.
An applicable window without a readable percentage still counts toward expected coverage. The proof
affects the report cache key, and the provider report keeps its existing JSON shape.

## Codex snapshot writes

The Codex writer publishes one complete v1 JSON snapshot. History precedes the frequently
changing fields so changes to their lengths leave history offsets stable. The history store
caches only the JSON encoding of each validated account envelope. Insertion and eviction
invalidate it, an identity change replaces the bucket, and every save still prunes expired
samples. The disk encoder orders envelopes by latest observation time, oldest first, to
keep variable-width updates near the end. It preserves sample order. The copy-returning
history API remains independent of these cached strings.

On macOS, `src/config/snapshot-clone.ts` stages large snapshots (at least 128 Ki UTF-16 code
units, at most 4 MiB encoded) on one private descriptor unlinked while empty. It compares
16 KiB blocks with the previous encoded bytes in memory, writes changed blocks and trims
any stale tail. A filesystem clone supplies the private temporary file to the atomic
writer. Only the unnamed descriptor is cloned. The writer never clones a published path.
A changed length within history can shift subsequent blocks and increase the write cost.
The descriptor and previous buffer are released on reset, a destination change or failure.
Small snapshots and other platforms use ordinary atomic writes. A failed staging write
falls back to a complete private write. Its temporary name is distinct from the empty
staging entry. Cleanup only removes a staging name matching the still-open descriptor.
If identity cannot be confirmed, the empty entry may remain without blocking publication.
Darwin tests probe the volume directly and require the native path when supported.
Before starting a new staging descriptor, the writer looks for a possible clone
left beside this resolved target, including after a quota reset or process restart.
It inspects at most 1,024 directory entries. A matching name, an incomplete scan or
a failed read-open probe on a disposable empty file selects ordinary writes before
staging any history. The probe and the data-bearing inode are separate. A matching
name never authorizes reading or removing the file. A busy directory or a concurrent
writer can therefore temporarily prevent cloning. After a failed preflight or native clone,
the writer defers cloning for up to one minute on that target. Resetting the writer,
saving an ineligible snapshot or failing the full write clears the delay. No retry timer runs.
All full-write fallbacks use the ordinary sequence suffix, including during cooldown.
This preserves the filename budget even when a symlink resolves to a long basename.

The writer opens the clone without following links. If that open reports descriptor
exhaustion (`EMFILE` or `ENFILE`), the writer records the entry's identity, closes its
unnamed staging descriptor and retries the open once. A different device, inode or
change or modification timestamp aborts publication. Other open errors are not retried.

If verification open is denied (`EACCES` or `EPERM`) or the retry still reports
descriptor exhaustion, the writer releases staging and checks the resolved target
again. For an unchanged target it saves the current payload through the ordinary
exclusive-create writer using a fresh name. It never publishes or removes the
unverified clone. The writer uses ordinary saves until an explicit quota reset or
process restart, even if the full write fails or a small snapshot intervenes.
A new writer checks for the residual again before enabling clones.

An initial descriptor metadata error allows one retry on that descriptor for cleanup
only. Other open errors, failed metadata or identity checks and failed publication
hooks abort the save without a second publication attempt. Cleanup requires the same
device and inode. The writer checks identity, permissions, link count, size and
timestamps again after the last destination validation callback.

Each unverified clone can leave a private `.ocx.<pid>.<uuid>.tmp` sibling of up to
4 MiB logical size. The open-denial and persistent descriptor-exhaustion fallback
limits this case to one such clone per writer between resets. The directory check
prevents another sequential writer from adding a clone while the entry is visible.
It is not a cross-process lock. Already active writers, moved files or changed targets
can leave more copies. Neither later saves nor a quota clear delete unverified entries.

When the writer reports a possible private residual, Codex emits a local
`[codex-quota]` warning once per writer, including when a full-write fallback succeeds.
The warning omits paths, account data and error details. It does not describe whether
the named snapshot was saved. Investigate the resolved cache directory locally and
verify ownership independently before any removal. A filename match alone is insufficient.
A process that exits before reporting cannot issue this warning.

A reader always opens the last published snapshot. An exit before rename leaves the prior
revision authoritative and a later exit leaves the new one. A private unpublished temp may
remain after abrupt exit and is never replayed. There is no companion journal or migration.
The existing best-effort debounce and power-loss durability are unchanged. The disk reader,
credential admission, freshness checks and main-policy evidence rules are unchanged.

## Bounded write deferral

Both writers coalesce updates with a 250 ms idle debounce and a one-second maximum
deferral from the first pending update, measured on the monotonic clock. Continued
observations cannot postpone the scheduled write beyond that deadline; event-loop delays
and disk failures remain best-effort. This uses the same maximum deferral as the quota
reset ledger in `src/quota/reset-seen-store.ts` without making producer calls write synchronously.

The timer snapshots the latest accepted state and resolves the configured home when it
runs. A newer queued snapshot only replaces one for the same home. Each keeps the bytes
captured when its timer fired, even while an earlier write is blocked. Server shutdown waits for queued and active writes for the startup home before releasing
its writer lease, even if the configured home has changed. Completion, failure, and cancellation reset the deadline. Clearing all Codex quotas
cancels pending snapshots. Clearing one account removes its rows, evidence and history from
each home's captured snapshot. A queued save keeps its place. An active save is replaced
through the same admission and drain path. An unfired timer keeps its deadline. Provider cancellation discards the pending row and verdict callbacks.
On Windows both writers publish through the asynchronous atomic writer once admission returns, so the
permission commands for the private temporary file run as awaited child processes instead of holding
the event loop. The provider writer reads its rows when admission returns. Its saves run one at a
time, and a save still waiting behind a running one is replaced by a newer snapshot of the same file.
Clearing one provider, forgetting one account or reconciling removed accounts invalidates provider
saves that have not landed and then schedules the replacement: a waiting save never starts and a
running one is refused at its rename. Before releasing its writer lease, server shutdown waits for the
fired Codex saves of the startup home and for the fired provider saves, and looks at both again after
each provider save it had to wait for. Other platforms keep the synchronous provider write inside admission.
Atomic replacement and account identity checks stay with the existing writer and producer.

tests/codex-integration/codex-quota-persistence.test.ts and
tests/providers/provider-account-quota-persistence.test.ts check real disk contents under
controlled timers: idle debounce, consecutive sustained-update windows, cancellation and
home reset, removed rows, latest provider callbacks, and recovery after a failed write.

A successful current-credential Main or pool WHAM observation with no usable quota or credits retracts prior short-window absence evidence while retaining last-known usage. Prefetched provider reports revalidate that evidence against the current observation before aggregation.
