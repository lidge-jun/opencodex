# 010 — Contention-safe commit

Revision 5. The refresh flight stays alive until its commit settles, joined accounts are written in the owner's own
commit, and only callers have a deadline. Revision 1 ended the flight at the deadline. Revision 2 saved joined accounts
separately. Both left moments when another caller could send the spent token.

Amended after the check-phase audit, which found three P1 and three P2 issues in the first implementation: the slow retry could
outlast shutdown, an unchanged bearer could replace a WHAM plan, callers could pile up behind an endless commit, a second forced
caller could get a false conflict, the caller deadline restarted on a second refresh, and one test contended only one commit.

## NEW `src/codex/rotated-credential-commit.ts`

- `commitWhenUnlocked(attempt, isContention)`: runs `attempt` at once and retries only when `isContention(error)`.
  Delay is half fixed and half random, 25 ms doubling to 250 ms. After `CODEX_REFRESH_COMMIT_WAIT_MS` it logs one fixed
  warning without account data and retries every 2.5 to 5 s on timers that do not keep a process alive, until the attempt settles.
  The shutdown sweep ends the current pause and returns to the 250 ms ceiling, because only about two seconds remain.
  At the 32-flight cap that averages about 9 attempts per second.
- It takes no abort signal. The old token is already spent, so stopping early can only lose the successor.
- `settleBeforeShutdown(work)`: tracks a refresh from its start and registers one asynchronous hook in the existing
  core-owned registry. If the shutdown deadline wins, the registry logs an incomplete teardown and shutdown reports failure.
- `setCredentialCommitTimingForTests`: replaces clock, sleep, random and the caller deadline.

## MODIFY `src/codex/quota-recovery-timing.ts`

- NEW `CODEX_REFRESH_COMMIT_WAIT_MS = 25_000`. `QUOTA_RECOVERY_LEASE_MS` is unchanged; the lease no longer has to guess how long a commit takes.

## MODIFY `src/codex/quota-401-recovery.ts`

- A claim cannot expire while a forced refresh for its account is still running. `account-store.ts` counts forced refreshes by
  account from before the flight starts until after `onSettled` has run, and exports `isForcedCodexRefreshRunning(id)`.
  The lease check used by claiming, reconciling and sweeping reads it. The new generation therefore never becomes visible
  while its claim is missing or replaceable. An abandoned claim with no running refresh still expires as before.

## MODIFY `src/local-credentials/generation.ts`

- `CredentialPublication.fenceWaitMs?`: optional, default unchanged (10 s). Only the pool refresh commit passes 0.
  Consumer: `publishCredentialSync`. Serialization: N/A, in-memory option.

## MODIFY `src/codex/account-store.ts`

1. `persist(store, fenceWaitMs?)`: when `publishCredentialSync` throws `SQLITE_BUSY*` before the write callback started, raise
   `CodexCredentialRefreshLockTimeoutError`. A flag set inside the callback proves the stage. Later errors pass through unchanged.
2. `withCredentialMutationLockSync`: if the callback finished and `COMMIT` then failed, return its value. The rename has already
   published the credential, and the rollback covers only the config-generation table. Releasing the grant file lock
   tolerates the same `COMMIT` error, which otherwise replaced a stored refresh with a failure. The new test found this.
3. `RefreshFlight` gains `joiners: Map<id, generation>` and `committing: boolean`.
4. A caller that joins a flight registers its account and stored generation before it waits.
5. `commitRefreshedCodexCredentialWithAliases` takes the joiners. In the same store write it moves a joined record when the
   record still has the registered generation, is live and not source-owned, still names the spent grant, and belongs to the same
   non-empty upstream account. The bearer is not a condition: the record must leave the spent grant either way. It appears in
   `propagatedAliases`, so generation handoffs, plan notes and quota fencing already cover it. A joined caller whose stored
   generation equals that receipt returns the stored credential as `joined-lineage`. A forced caller whose rejected bearer came
   back unchanged gets `rotated: false` on the committed generation.
   Callers that join after the commit are stored by the flight as well (`adoptRefreshedCredentialForJoiners`), through the same
   retry, before it gives up the grant and its file lock, so the former separate save is gone. The refreshing account's callers do not
   wait for these copies. A copy is still made when that account has logged in again, because it is the joiner's only live token. If the record's generation changed while the
   caller waited and it still names the old grant, the caller gets a generation conflict and nothing is overwritten.
6. The owner commit runs through `commitWhenUnlocked` inside the flight. The grant file lock and the `refreshLocks` entry stay
   held until it settles. A flight that is `committing` is never evicted as stale. Once the commit is `overdue`, new callers are
   registered for the store write and refused at once, so waiting callers stop accumulating. The exception is a caller that
   settles a recovery claim, at most one per account. The refusal ends as soon as the credential is stored.
7. Only callers have a deadline: refresh ceiling plus commit wait, 30 + 25 = 55 s, below the 60 s grant-lock staleness. It uses the existing `awaitOwnCancellation`, so it ends
   one wait and leaves the shared work alone, and it carries over when the caller has to run a second refresh. `forceRefreshCodexPoolToken` applies it outside its settlement promise. The
   quota claim therefore settles on the real commit outcome.
8. Directly before the token request, a refresh that finds the shutdown sweep already started
   (`didRunOptionalShutdownHooks`) stops with the retryable `CodexCredentialRefreshBusyError`. The old token is still unspent.

Every attempt calls the generation-guarded writer again with the generation captured before the wait and reloads the whole store under the lock.

Lock errors other than `SQLITE_BUSY` are retried too. Nothing was written and this process holds the only live token, so
failing would lose the login.

Same-grant sibling adoption inside a flight uses the same retry, so it does not block the event loop on a busy fence.
A review comment on the pull request pointed out that this save and the former late-join save waited synchronously for up to 10 s.
The review of that change then found that callers already served were waiting for the copies, that a caller could join between the
last check and the end of the refresh, that a copy was dropped after an owner login, and that the file lock was released too early.

## MODIFY `src/types/accounts.ts` and `src/codex/plan-from-token.ts`

- When a refresh returns the same access token, the generation moves and the JWT does not. The record then keeps the generation
  that introduced the token in the optional `accessTokenGeneration` field, written in the same atomic store write. The plan
  reconciler compares that generation with the WHAM observation, at once and after a restart.
- Chain: created by `unchangedAccessTokenGeneration` in the refresh commit and the late-join save; serialized with the record;
  an absent or non-numeric value reads as `generation`; the only consumer is `plan-from-token.ts`.
- Compatibility: this is an added optional key. Older versions accept and carry unknown keys, and drop it on their next refresh of
  the account, which restores today's behaviour. No existing key, version or file changes.
- An earlier revision moved `planCredentialGeneration` in `config.json` instead. The audit showed that this second file write
  could fail or block on its own after the credential was stored.

## Known limits

- The pending successor lives in one process. If contention lasts past the 60 s grant-lock staleness, another process can
  send the spent token. If the process exits while the lock is still busy, the account needs a new login. Closing either
  gap needs a durable record of pending commits, which is out of scope.
- An account that shares the grant with a different old bearer and does not join before the flight ends keeps the spent grant and
  needs a new login, as today.
- An owner re-login during the wait makes the commit fail its generation check. A joined or dormant alias on the old grant then
  needs a new login. This already happens when the re-login lands during the token request.
- A joined or dormant alias is visible before the quota fence for it is recorded, as today. A quota 401 in that gap can
  start one extra refresh of the live token. The plan audit rated this P2. A copy stored for an ordinary late joiner gets no quota
  fence at all, also as today.
- A late joiner that cannot take the copy, for example from another workspace, learns so only after the contended save.
- A failed `COMMIT` can block for the existing 2 s reader wait, so a caller deadline can overshoot by that much.
- Filesystem errors after the atomic writer's own retries (for example a Windows sharing violation) are not treated as contention.

## TESTS

`tests/codex-integration/codex-account-store-commit-contention.test.ts`: one case for each accept criterion, plus the publication
fence, a failed `COMMIT` after the write, an overdue flight older than the eviction threshold, forced-refresh settlement after the
caller deadline, two joined callers for one account, a late conflict after every waiter has left (no unhandled rejection, entry
released), a joined account whose rejected bearer comes back unchanged, a same-grant replacement of a joined record during the wait,
and a refresh refused after the shutdown sweep. In the same file: a quota claim older than its lease survives sweep, reconcile and a
second claim attempt while the commit is pending, and the committed generation is spent afterwards.

## DOCS

`structure/providers/openai-accounts.md`, `structure/catalog.md`, `structure/ops/docs-and-release.md`, and `structure/remote-link.md` for the fence option.

## Verification

```bash
bun run typecheck
bun run structure:check
bun run privacy:scan
env -u NO_PROXY -u no_proxy bun test tests/codex-integration/codex-auth* tests/codex-integration/codex-account-store* tests/codex-integration/codex-main-account-refresh.test.ts tests/config/config-mutation-lock.test.ts tests/config/local-credential-generation.test.ts tests/oauth/ tests/usage/quota-401-recovery.test.ts tests/usage/quota-401-recovery-runtime.test.ts tests/responses/responses-pool-401-refresh.test.ts tests/lab/core-lab-boundary.test.ts tests/test-layout.test.ts tests/test-layout-tooling.test.ts tests/ci-workflows/file-size-ratchet.test.ts tests/ci-workflows/repo-hygiene.test.ts
```

All exit 0.
