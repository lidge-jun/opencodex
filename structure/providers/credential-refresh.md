# Credential Refresh Protocol

Every refresh token that OpenCodex sends goes through `src/oauth/credential-protocol/index.ts` (OCP1).
A refresh token usually works once. Losing the answer loses the login, and sending the token twice can
make the provider revoke it. The protocol writes down each step, so a killed process, another process
or an older version never has to guess what happened to a token.

## Scope

| Login | Entry |
|---|---|
| Every OAuth provider in `src/oauth/provider-table.ts` that exchanges a token | `src/oauth/refresh-lock.ts` |
| Codex pool accounts | `src/codex/pool-token-exchange.ts` |
| The native Codex login | `src/codex/main-account.ts` |
| Expired vendor CLI logins and imported accounts without a stored row | `src/oauth/detached-exchange.ts` |

`src/oauth/credential-protocol/provider-class.ts` has one row for each provider. A provider that is
missing there is never replayed. Long-lived keys are `durable` and take no part. Google application
default credentials (`src/lib/gcp-adc.ts`) take no part either: gcloud owns the file, the refresh token
is reusable, and a refresh changes neither the file nor the stored entry.

## Files

All are private files in the OpenCodex home, listed in `src/state/formats.ts` and for uninstall.

| File | Content | Holds a token |
|---|---|---|
| `credential-wal/<grant>.json` | The record of one exchange | yes |
| `credential-lease/<grant>.sqlite` | The lock of one token, always empty | no |
| `credential-retired.sqlite` | Hashes of tokens that must never be sent again, with their successors | no |
| `credential-refresh-stats.sqlite` | 5xx answers and the logins that followed, for `ocx doctor` | no |
| `credential-drain-journal.json` | Pauses of Codex pool accounts that a downgrade added | no |

A grant is the SHA-256 of `ocx-grant-v1`, the token authority and the refresh token. Rows that can hold the
same token share an authority: both Anthropic instances, xAI and the legacy Grok login, and the ChatGPT
slot with the Codex pool and the native login.

## Order of one exchange

1. Take the lease, an exclusive SQLite transaction that the system ends with the process, and then the
   lock files that releases up to 2.100.38 respect. Waiting ends after 60 seconds with a retryable error
   and never marks an account.
2. Finish an earlier record of this token.
3. Read all stored rows again. A pause, a deletion or a new login decides here.
4. Write the `dispatched` record and sync it to disk. If that fails, nothing is sent.
5. Send once, for at most 45 seconds. A client that disconnects does not end the request.
6. Write the new refresh token to the record as soon as the answer is parsed, before any other request.
   `partial` means that another request is needed, for example the Copilot exchange. If the answer names no new
   token, the record stays `dispatched` until the answer is complete, because only a complete one proves that the old
   token is still valid.
7. Save the result to every row that held the token, or for which the token of a vendor CLI was sent, compared by login id and generation, with one write
   for each store.
8. Retire the old token, delete the record, release the locks.

A caller waits 30 seconds for the save. After that it gets the new access token from memory, but only while the stored
login has the tokens and the account that it had before (`src/oauth/credential-account.ts`). The save
continues with all locks held, the claim on the native login included. The lock files are renewed every 15 seconds, because an older version takes
over one that looks 60 or 120 seconds old.

The lock files are taken for every row that holds the token. A row that is not proven to be the same account
does not get the result, but an older version could still send its token.

### Older versions

Releases up to 2.100.38 read neither the records nor the list of used tokens, and they may run beside this
version or replace it without any of its programs running, for example with `npm install`. So every block for
them belongs to one token. It ends with a new login in either version, and no file has to be removed by hand.

- An `auth.json` account whose token must not be sent is stored as paused, with the details of an automatic
  pause (`src/oauth/used-token-pause.ts`). Older versions never refresh a paused account, and their login lifts
  a pause that has details. This version reads the account without that pause and can use its access token.
- The lock file of a Codex login is named after its token. It gets a time in the far future before the token
  leaves, and stays when the token must not be sent again. If the time cannot be written, nothing is sent.
- The lock file of an `auth.json` account is named after the account. It is held until the pause is stored and
  never outlives the exchange, because it would stop later logins of the account too.

The pause names its token in the revision of the pause. That field also says whether the account really needs a
login and whether the user had paused it, because older versions keep it when they rewrite the file.

A lock of an older process is taken over only when that process is gone. If it still runs, however old its lock
looks, it can have read the token already, so the caller gets a retryable error with the PID. Gone means that no
process has this PID, that it is the PID of the caller itself, or that its command line names neither Bun, Node nor
OpenCodex. No time is compared, because the clock can have been set since.

A lock of this version names the token of its exchange. A refresh with another token of the same account takes it over
when the lease of that token is free, and never before, however old the lock looks. A lock is taken over in place, so its
owner is checked by the file and by the owner that the file names.

An abandoned lock is taken over in place. Removing it could remove the new lock of an older process. An older
process that saw the same abandoned lock can still remove ours, or a later one, at any later time. The takeover
therefore first adds a hash of the lock's name to the list of used tokens. From then on the account is paused for
older versions before each of its tokens leaves, and the send is given up if the lock was lost before that. The
saved result ends the pause. Other accounts are not paused during a refresh, because an older version would then
fail at once instead of waiting for the new token.

The record is written right after a last read of all stores. If one of them cannot be read, or a login that has no
lock yet holds the token by then, nothing is sent. The same goes for an entry that this version cannot read and that
holds this token, for example one with a damaged mark of a logout or a link. An unreadable entry with another token
stops nothing, but a record that names its account stays until the entry can be read. Once the record is on disk, writes of
`auth.json` that began earlier are awaited and the stores are read again. A login found only then stops the send as well,
and so does an account that was paused, removed or replaced meanwhile. A login of this version that brings the token
later is blocked for older versions by the write that stores it: an `auth.json` account with the pause, a pool account
with the lasting lock file. If an older process still has that file, the login is refused with a retryable error, because
that process removes the file when it is done. It is refused as well while a drain or a recovery works on the token and the
file there does not last. The lock file of a ChatGPT token is therefore taken before every send, also when no pool
account has the token yet.

`auth.store.lock` is removed when it looks 30 seconds old, and its writer can still be suspended then. A writer of this
version checks inside the publication fence (`src/local-credentials/publication-fence.ts`) that it still has the lock
before it replaces the file, and whoever takes the lock passes that fence before it reads. So a writer that lost the
lock never publishes its old copy. The lock of an older writer is removed only when its process is gone.

The caller takes responsibility for releasing the lock files before it checks older refresh intents or
abandoned locks. If those checks fail, the token lease and any native claim stay held until cleanup finishes.
The locks are released only after every block is on disk. If one cannot be written, the process keeps the locks and
tries again, also at startup and when it only refuses a used token. If the process is killed before that, the next
start does it, and until then an older version can take over a lock that looks old enough.

If the token of a vendor CLI was sent for an account and the result is unknown, the stored token of that account is
blocked too, because an older version that tries it goes on to the token of the CLI. The record names the token that
the account held (`heldGrant`), so neither a crash nor another access token in between changes this.

A record of an older exchange that produced the token is finished first. If one of its rows cannot be saved
yet, the caller gets a retryable error. The record of a login in progress has no rows. When that login is tried again
and its access token is missing or has expired, it goes on with the new refresh token.

Lock order: native login claim, lease, older lock files, store lock, configuration lock. A process never
waits for an earlier lock while it holds a later one.

### When Codex sends the token

If a supported Codex is installed, OpenCodex asks it to refresh the native login (`whileOwnerRefreshes`). That
request follows the same steps. The record is written before Codex is asked, and only the login file that Codex
saved ends it. Codex reads that file when it starts. So OpenCodex waits for its first answer and checks that the file
was not written since the record was prepared and still has the recorded token before it asks. The times of the file show
that only when the clock of its filesystem has passed them, which can take two seconds after a write
(`src/oauth/file-stamp.ts`). If that clock cannot be read, the file has to stay unchanged for longer than that. If the file was written, or if Codex did not start, nothing was sent and the record goes. A new token in that file also reaches the rows of the same account. If the file did not change,
the outcome is unknown and Codex is not asked again for that token. Codex can still refresh it by itself, and
OpenCodex then uses what Codex saved. A login that Codex keeps only in the system keyring has no record, because
OpenCodex never sees its refresh token.

### Home lease

A refresh checks that this process may write to the home before it takes a lock, and again right before the token
leaves ([writer epoch](../home-lease.md#taking-over-and-the-writer-epoch)). A busy check is waited for. Any other
refusal, for example because a server of another engine owns the home, sends nothing and marks no account. If the home
is refused only after the token was sent, the new token stays in its record, callers can use its access token, and the
save is repeated until it is allowed. If another process took the home over, that process finds the record.

## After a failure

| Answer | Effect |
|---|---|
| Proven unsent (DNS failure or refused connection) | The record goes, the token may be sent again. |
| 429 | The same, except for Nous, where any answer can follow a rotation. |
| `invalid_grant` and the other codes of a dead token | The account asks for a login, the token is retired. A token that only Codex pool accounts hold follows the [rules of the pool](codex-pool-token-lifecycle.md#refused-grant) instead, except after `refresh_token_reused`. |
| 5xx, timeout, lost connection, unreadable answer, answer without a usable token | The token is never sent again. The access token is used until it expires, then the account asks for one login. |

If the answer proves another account, no account gets its token, and the account asks for a login. The record keeps that
token until the used one is gone, because it is the only copy. That also holds for a chain of `unverified` tokens: the
last record stays while the account still holds the token that the chain began with.

A ChatGPT login can move to another workspace, which the new access token names. The native login and the ChatGPT slot then
take the account ID of that token. A Codex pool account stands for one workspace, so it keeps only the new refresh token and
[asks for a login](codex-pool-token-lifecycle.md#other-workspace). That holds whichever login sent the token, and in the drain too.

Anthropic can name the account only in a second request, and the proof of a stored account belongs to one access token. So
if the stored account is proven, the record marks the new token `unverified` until the whole answer was checked. No account gets such a token, neither from
recovery nor from the drain. The next refresh finishes the check (`src/oauth/unverified-successor.ts`): with the access
token of the record while that is valid, otherwise with a new exchange. While the account cannot be shown, the new token
stays in the record, the caller gets a retryable error or the stored access token, and no account is asked for a login.
A running refresh keeps its locks until the record has the complete answer, because no other place may hold it. If the
process ends before that, the locks are gone, and the incomplete record alone keeps the old token from being sent. If the answer kept the
refresh token, that token is not retired: the record holds it back until the check, or until the new access token expired.
So a process that ends in between costs no login. If such a waiting token was sent and brought no login, the records
that led to it become unknown outcomes, and the account asks for a login. The import of an expired Claude Code login follows the same rule for a
proven stored account with the same token.

An uninterrupted refresh of a stored account is saved also when the answer names no account and the profile service
cannot be reached. The new access token then carries no proof of the account. Otherwise an outage of that service would
stop Anthropic logins from renewing. An answer that names another account is always refused.

Cursor can end the session in the answer that holds a new token. The record says so (`needsLogin`), and one write
stores the token and the request for a login. A refusal marks the account only while it still holds the token that was
sent, or the one that came with the same answer.

A newer token of the vendor CLI ends an unknown outcome when it proves the same identity (Anthropic, xAI,
Kiro, Codex). Otherwise a new login does.

## Recovery

`src/oauth/credential-protocol/recovery.ts` finishes a record at startup, at the next refresh of the token
and after a login. A rotated token reaches every row of the same account that still holds the old one, also a new
login that brought the old token back, because the new token is its only valid successor. The same account means the
identity in the record. For Claude accounts that is the proof bound to the access token; the stored account ID is only a
label. The proof is compared again in the write that saves the result, and an answer for another account overwrites nothing.
A stored login can lose its proof while its token is on its way. The account in the record then still decides, in the
check of an `unverified` token, in recovery and in the drain. The generation of the native login covers its account as well as its tokens. The identity of a login that replaced the recorded one proves nothing. A row that was logged out
is not recreated, and a login with a token of its own is not overwritten. If only a login that is not proven to be the
same account still has the old token and no login has the new one, the record stays, because it is the only copy. It also
stays, `unverified` or not, while the entry of its account cannot be read. Only a complete answer that kept the refresh token is
dropped once its access token expired, as described above. A record that cannot be read, or that a
newer version wrote, blocks its token and is kept. A native login in another `CODEX_HOME` waits for a process that uses it.

## Going back to an older version

An older version cannot read the records. `src/update/credential-drain.mjs` therefore runs
`src/oauth/credential-protocol/drain.mjs` after the proxy stopped and before the older version is installed or
started: for an update to a lower version with npm, pnpm or Bun, for the automatic rollback of a version that
did not start, and for the boot repair that restores a backup. The launcher runs it before it records the first
step of a rollback. The startup selector relies on that order: it finishes a recorded rollback without a drain of its own. The rollback command of the container image runs it
too ([container state](../ops/container-state.md)). The program imports nothing from this repository
and runs as a copy outside the package, with the Bun of the preserved version when there is one. On macOS it loads
`bun:ffi` for the full disk flush, because nothing else reports whether the drive confirmed it. Without that
confirmation the downgrade is refused. On Windows it gives every new file to the current user alone before it writes a
token into it, with the system folder that its caller got from Windows itself. If that fails, the downgrade is refused.

It first proves that no server uses the home, and takes the lease of every record before it reads one. A command that
still refreshes a login, or starts to, stops the downgrade. It saves every rotated token, except an `unverified` one. An older
version cannot check that, so its record stays as it is and the account is blocked for the older version only. If this
version runs again before a new login, it finishes the check. It blocks each login whose
token must not be sent:

- An `auth.json` account gets `needsReauth` and the pause for older versions described above. Anthropic and
  Nous also get their note of a refresh without a result, which names the used credential only.
- A Codex pool account gets the terminal validation mark, a place in `pausedCodexAccountIds` with the details of
  an automatic pause, and the lock file for that one token. The last one is needed for the quota button of the
  dashboard, which looks at neither mark.
- The native login has no such mark, so an unknown outcome there refuses the downgrade.

If anything cannot be read, saved or blocked, the updater reports `recovery_required` and keeps the installed
version. The records then stay. Nothing is changed in that case, except when a write failed, an older command took a
lock or Codex signed in or out while the program was writing. Right before replacing Codex's `auth.json`, the program compares its bytes with
the same snapshot it parsed, because Codex knows none of these locks. Then the blocks and saved tokens that were written stay as well,
and the next run goes on from there. `src/oauth/drain-pauses.ts` lifts the pauses of pool accounts that got another
token without a login. The journal names the revision of each pause, so one that the user set later stays. If the account cannot be read, its pause stays too.

Not covered: an old `auth.json` that a user restores by hand while an older version runs, a second OpenCodex home
that shares one `CODEX_HOME` (they exclude each other but do not see each other's records), and an older command
line that runs right after a refresh was killed, before anything recovered or drained. Two older cases remain for an
`auth.json` account while an older version runs beside this one. Two older processes can find one abandoned lock, one
removes it, and the other is suspended right before it does the same and goes on during a later request of this
version. And if the computer or the process of this version is suspended (for example system sleep, SIGSTOP or a
debugger pause), or its system clock is set forward, by two minutes or more during a refresh request while an older
2.100.38 process runs, that process can take the lock, because its time looks too old.

The lock files of 2.100.38 hold a bare PID and nothing about its PID namespace. If a container and its host, or two
containers, share one OpenCodex home, an older process that is frozen in the other one looks gone, and its token can
be sent twice. An older process that imports an expired vendor CLI login itself while this version sends the token of
that login is not stopped either. It reads the file of the CLI and takes no lock, and this version does not change
that file. The vendor CLI can do the same when it refreshes at that moment.

## Native Layer-2 crate (`native/ocx-credentials`)

`native/ocx-credentials` implements the crash-safe 9-step credential refresh typestate protocol in Rust
(`#![forbid(unsafe_code)]`, Layer 2, zero HTTP/TLS/`ocx-store` dependencies) for future opt-in Rust engine
work while Bun TypeScript remains the sole default shipping runtime. It checks shared ownership in
`credential-engine.sqlite` (returning retryable 503 `ReadOnly` on engine or generation mismatch), acquires an
OS-released bundle lock paired with `credential-lease/<grant>.sqlite`, persists TS-compatible `credential-wal/<grant>.json`
records (`dispatched` before a linear single-use `SendOncePermit`, `rotated` before profile/plan/project lookups),
applies generation-checked CAS atomic `0600` updates to `auth.json` and `codex-accounts.json` while preserving
unknown JSON fields, and never resurrects logged-out or tombstoned accounts.

## Tests

`tests/oauth/credential-protocol-kill.test.ts` kills real processes after each step against a token server that
revokes a token used twice. The files `credential-protocol-kill-*.test.ts` beside it let 2.100.38 take over. Each runs
alone in the full suite (`scripts/test.ts`), because that version waits up to 30 seconds for a lock. `tests/oauth/credential-protocol-families.test.ts` checks
every provider family for the record before the request and for the new token on disk before any follow-up request.
`tests/oauth/ocx-credentials-interop.test.ts` exercises cross-engine TS and Rust hash parity, lock contention, and
crash recovery across `dispatched`, `rotated`, post-commit, and logout boundaries.
`tests/update/credential-drain.test.ts` and `tests/update/update-plain-downgrade.test.ts` cover the way back.
