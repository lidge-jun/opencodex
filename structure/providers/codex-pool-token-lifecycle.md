# Codex Pool Token Lifecycle

`src/codex/token-expiry.ts` decides when a pool access token is due, `src/codex/refresh-grant-state.ts`
holds what a refusal proves, and `src/codex/account-store.ts` owns the file and its locks.
`tests/codex-integration/codex-team-token-lifecycle.test.ts` covers this document, and
`tests/codex-integration/codex-team-token-crossing.test.ts` the order of failures and successes.

## Credential storage

`codex-accounts.json` is a flat map. `src/codex/account-store-fields.ts` keeps opaque rows and
sections out of routing, and binds unknown record and credential fields to the original account ID.
A rotated grant may reach several aliases, each of which retains its own extensions.
Private bearer and claim fields stay with the same token and claim on that account. Logout writes
only a generation and deletion time. A later login at that ID inherits no deleted fields.
The disk projection is separate from the working store that receives pending changes. Only a
successful publication acknowledges those changes on that same object. A readable sibling cannot
acknowledge evidence for an opaque or missing row. A shared acceptance, claim settlement or
workspace mismatch saved for some holders retries only the outstanding holders. A workspace
mismatch keeps the generations that held the grant before the exchange as well as those seen
at publication, so even a failed lock acquisition leaves the aliases covered.
If an eligible alias becomes unreadable during the exchange, the owner can still commit.
This process keeps the rotation pending for that alias at its original generation, grant
and workspace. A further rotation of that grant updates the pending credential. A mismatched
workspace leaves only the grant and the reauthentication verdict. As with other unsaved
changes, a process exit before the alias becomes readable can require a new login.
A settlement keeps its lease until all affected holders have been accounted for or the
writer loses its authority. `tests/codex-integration/codex-team-token-recovery.test.ts`
covers failed writes and lease lifetime.

The [credential storage rules](generic-account-pool.md#credential-storage) also apply here.
Only pool login publication in `src/codex/auth-api/login-flow.ts` can recover broken JSON.
`tests/codex-integration/codex-account-store-preservation.test.ts` covers these writes.

## Expiry

A request refreshes a token five minutes before it expires, the token guardian thirty
(`src/oauth/token-guardian.ts`). The stored expiry is the earlier of the response's `expires_in` and the token's own `exp`, at most 14 days
ahead. `exp` is read without a signature check. It only times a refresh and never proves a token valid.
An `exp` that has already passed when the token is issued is ignored, because it means that the local clock is
ahead. Using it would refresh again on every request. If such a token really is stale, upstream answers 401
and the limits below apply.
If the refresh fails while the old token still works, the account keeps serving with it until one minute
before its expiry (the earlier of the stored one and `exp`), and at most 24 hours after the failure. A rejected token, a terminal verdict and a
deactivated account or workspace get no such time. A token endpoint that is down is tried every 30 seconds
during that period, not on every request.

## Refused grant

When the token endpoint refuses a grant for good, every account holding it is stamped
with `refreshGrantFailedFingerprint` and the endpoint's code, apart from any verdict about the account. Each refresh checks the stamp before it starts and
again under the grant's file lock, right before the request, so no process sends that grant again. An
explicit refresh does not either. The owner of the lock renews it while it works, so a save that waits for
a busy config lock does not let a peer take the lock over.

A new login or a completed validation lifts the stamp, on every account that holds the grant, and the grant
may then be sent once more. If it is refused again, all of them are stamped again. A stamp that is still
waiting to be saved then is dropped. A login or validation that could not be saved lifts nothing, neither on
disk nor in the current process. What the refusal said about another account itself stays there, and a
stamp never replaces a verdict that names a reason.
Two limits are accepted:

- The stamp needs a writable home. If the write fails, the error is logged and only the current process
  stops resending the grant. A restarted process sends it once more.
- A process that dies after the refusal arrives and before the stamp is saved leaves nothing on disk, so
  the next process sends the grant again. Closing this needs a record written before the request.

## Rejected token

Upstream can answer 401 to an access token and a refresh can return that same token.
`sameBearer401State` holds two facts about it, both keyed by the token's SHA-256. The count of such rounds is
shared by every account that holds the token and survives a refresh that rotates only the grant. Whether
upstream rejected the token on this account (`rejected`) is kept for each account.

**An account needs a new login when its token was rejected there and the count is two.** The first round
only fails the request, without sending the token again. From the second on, no caller refreshes that token,
whether it follows a 401 or an expiry. The verdict is stored and holds after a restart. An account whose
token was rejected only elsewhere may send it until it expires, and then needs a new login as well.

The state lists the id of each counted round. A 401 to a request that took the token before the last round ended belongs to
that round, on whichever account it arrives. A 401 to a credential that was replaced meanwhile changes
nothing. A rejected token gets no grace, also when the refresh failed for the moment, ran in another process
or was not started.
Time never resets the count. A different token, a completed validation, a completed warmup, or a 2xx to a
model request or usage read does. The 2xx also lifts the terminal verdict and quarantine that rested on the
count, and leaves a verdict with another cause. It reads and clears the token's history on every account
that holds it, and a refresh still running for an earlier 401 then does not count. If the config lock is
busy, the clear waits for it and removes only the rounds and rejections that existed when upstream accepted
the token, by their ids. The four codes below are not refuted by a 2xx. They end the credential until a new
login or a completed validation.
A 401 with `account_deactivated`, `deactivated_workspace`, `token_invalidated` or
`invalid_workspace_selected` is terminal at once. This holds for Responses, compact, the usage probe and
warmups, for the one replay after a refresh, for another account that takes the request over, and when
upstream forbids a retry. Such an answer ends only the
credential it was sent with. A refresh that keeps the token does not save that credential: the new grant is stored, and the token is not handed out. Any other final 401 is kept as a rejection. Search, image and audio requests
record the rejection but do not read the code.

Only one recovery from a 401 runs per token. An account with a grant of its own still refreshes when its
token is due. The recovery's owner stores a claim and holds a lock on
`codex-401-claims/<claimId>.sqlite` until the result is saved, also when a first attempt to save it failed. Another process replaces the claim only when
that lock is free or, without a usable lock file, when the owner's PID is unused or belongs to a process
with another start time. The age of a claim is never evidence, because a rotated credential can wait on a
busy config lock for any length of time. Replacing a claim does not count as a round, and a result that
arrives after its claim was replaced changes neither the count nor the account.

A usage read refreshes once per credential generation (`src/codex/quota-401-recovery.ts`). If that refresh
returned the same token, a later usage 401 may start the token's next round as long as the first one counts. A
model request that succeeded ends that count, but not the usage read's limit: the token works, and refreshing on
every poll would not change the answer of the usage endpoint. An ordinary usage read that succeeds lifts the
limit. The replay right after a refresh does not.

## Order of failures and successes

A failure can be written long after it arrived, because the config lock is busy or another refresh is
awaited. What was known when the response arrived, before its body was read, is therefore kept with it
(`AccountEvidence`, for an error `evidenceOf`). Everything that handles the failure judges by that, and it is
dropped if the token has proved good since. This holds for a rejection, a named verdict, a quarantine in
memory, the stamp of a refused grant and the result of a usage read. A refused grant ends the login after a
401 only while that 401 stands.

- A completed validation refutes every earlier failure of the token. Each one stores a new id
  (`codexValidation`), so other processes see it as well. Times are not compared. It counts once it is stored.
  If the config lock is busy then, it is lost: a guardian warmup is repeated by the next sweep, a pending
  registration stays pending, and an account that was given a terminal verdict during its warmup keeps it.
- A 2xx refutes earlier rejections of its token without a named reason. For a failure that is still waiting,
  only a 2xx in the same process does.
- A rejection starts no refresh once it is refuted. That is checked again under the grant's lock, right before
  the request, unless the token is due anyway or another caller waits for the same refresh. Such a recovery is
  no failure: it delays nothing, and a caller with a newer 401 starts its own.
- A 401 ends the token's grace in this process when it arrives. One that meets a newer grant for the same token
  is kept without another refresh.

What cannot be saved at once, because the config lock is busy or the store cannot be written, applies in this
process all the same: every load of the store shows a rejection, a verdict, the end of a recovery and a 2xx as
if they were saved, in the order they happened (`applyUnsavedChanges`). None is dropped while it still says something. The next successful write of any kind
saves them. Each of them is judged again by the record it meets, so a newer login or validation is not touched.
A refused grant has its own memory for this, described above.

## Other workspace

If a refresh returns a token that names another workspace, the new grant is saved and
the token is not. The account and its aliases in the same workspace keep their account id, lose their
access token and need a new login. Accounts of other workspaces that hold the same grant are not affected.
A writer fence refusal after rotation ends the caller's wait, including when the old bearer
has time left. The flight retains the grant lock and retries publication after repair. A changed
home or writer epoch ends that attempt without queuing the grant in a replacement home.
Other save failures leave the mismatch pending in this process for the next write.

An older version reads such an account as one with an expired token. Its background work skips the account because
of the terminal verdict, but an explicit quota refresh there sends the held grant. Do not share a home between this
version and an older one.

## Quarantine

A refresh failure carries the credential generation read under the grant lock, and the
quarantine names that generation. This holds for requests, 401 recovery, the usage probe and the token
guardian (`quarantineGeneration` in `src/codex/refresh-grant-state.ts`). An error without one is logged as `reauth_mark_skipped` and quarantines
nothing, so a late failure cannot disable a newer login.

## Account identity

Pool logins, account headers and request binding use only an explicit
`chatgpt_account_id` claim of the access token itself. An `organizations` entry is a membership and never
stands in for it (`explicitChatGptAccountId` in `src/oauth/chatgpt.ts`). A login token without the claim is refused before any request or write.
