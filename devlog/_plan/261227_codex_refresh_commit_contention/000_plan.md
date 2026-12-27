# 000 — Codex refresh commit under lock contention

## Loop-spec

- Loop archetype: satisfy-spec, one work phase, class C4 (credential persistence).
- Trigger: pre-release safety review reported that a rotated pool refresh token can be lost.
- Goal: a credential the token endpoint has already rotated reaches `codex-accounts.json` despite a busy config mutation lock.
- Non-goals: on-disk format, `withConfigMutationLockSync` acquisition policy, generic OAuth store locking, native-main `auth.json`, merging.
- Verifier: `bun test tests/codex-integration/codex-account-store-commit-contention.test.ts`. It imports `src/codex/account-store.ts` directly. Exit 1 on the unfixed tree.
- Stop condition: every accept criterion below has fresh evidence and the pull request is open.
- Memory artifact: this unit.
- Expected terminal outcomes: DONE, BLOCKED (push or forge permission), NEEDS_HUMAN (product decision).
- Escalation condition: a required change to the stored format or to the lock acquisition policy.
- Resource bounds: none stated; host limits apply.

## Observed failure

`resolveCodexToken` exchanges the single-use refresh token, then calls
`commitRefreshedCodexCredentialWithAliases`. That takes the config mutation lock once with
`busy_timeout=0`. When another process holds it, `CodexCredentialRefreshLockTimeoutError` leaves the
flight and the successor token is dropped. The store keeps the consumed token.

Reproduced at `bff45bea7` with a token endpoint that accepts each token once and a lock held for 150 ms:

```text
-   "outcome": "solo-access-2",
+   "outcome": "CodexCredentialRefreshLockTimeoutError",
-   "stored": "solo-grant-2",
+   "stored": "solo-grant-1",
```

## Other rotation paths checked

| Path | Result |
|---|---|
| Joined account adopting a shared flight (`resolveCodexToken`) | Same single attempt, so its record can keep the consumed grant. Included. |
| Same-grant sibling adoption inside a flight | Single attempt, but the credential is already stored, so nothing is lost. Unchanged. |
| Generic, xAI and Anthropic OAuth (`mutateStore`) | Separate file lock with a 5 s jittered wait behind a 30 s queue. Unchanged. |
| Native main (`persistRefreshedMainAuthJson`) | Takes no config mutation lock; the publication fence waits 10 s. Unchanged. |

## Work-phase map

| WP | Doc | Slice | Depends on |
|----|-----|-------|------------|
| wp1 | 010 | Contention-safe commit, joined accounts, tests, docs | none |

## Accept criteria

1. The reproduction fails before the change and passes after it.
2. Two accounts refreshing under one held lock both keep their successors. An unrelated write made during the wait survives.
3. A re-login during the wait wins; the late commit reports a generation conflict.
4. When the wait budget runs out, callers get the retryable error, later refreshes send no second token request, and the commit lands once the lock is free.
5. A joined account with a different old bearer is stored in the same write, even when its caller stopped waiting first.
6. A cancelled caller stops waiting while the commit still lands.
7. Shutdown waits for a pending commit inside its existing deadline.
8. No token appears in the thrown error or console output.

## Consultation

Architect consultation was not run. The lane packet grants delegation for independent audits only.
