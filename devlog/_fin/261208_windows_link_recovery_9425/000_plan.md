# Windows Link recovery: zero-filled Codex journal and stale connect marker (#9425)

Single implementation cycle. Source: origin/dev a0a3a59d7c (v2.100.16). Reproduced live on a
Windows 11 x64 Child running 2.100.12 (bundled Bun 1.4.4).

## Why

`ocx sync` and Remote Link Child enrollment failed with "Codex home ownership could not be
verified". The ACL and account-name casing were red herrings: a read-only diagnostic on the
Child showed `%USERPROFILE%\.codex\opencodex-journal.json` was 12,755 bytes, every byte NUL,
created during an unclean shutdown (the size reached the disk, the data did not). Every
identity, size and timestamp check in `readCodexHomeJournal` passed; `JSON.parse` failed, the
journal read as unknown, and every Codex write refused until the file was moved by hand.

Separately, a connect that died left `client-connect-pending`. `ocx disconnect --orphaned-token
--yes` refused on any pending marker and `ocx stop` kept its restoration obligation, so no CLI
command could recover without moving files by hand.

## Changes

| File | Change |
| --- | --- |
| src/codex/codex-home-owner.ts | a single-link regular journal that is empty or all NUL, read through the existing checked path, reads as missing; the next writer replaces it by atomic rename. Any other byte, a symlink or a second hard link stays unknown |
| src/client/lifecycle-lock.ts | lock A (`withClientConnectAttempt`, `tryHoldClientConnectAttempt`): one connect attempt, held for the whole attempt, released by the OS on process death |
| src/client/connect.ts | `connectClient` holds A outside the link apply lock |
| src/client/orphan-token-recovery.ts | probes A without waiting before L; while held, archives a pending marker with (or without) the tokens when the opened descriptor is over an hour old; a marker that appears or changes during the liveness check is refused |
| tests/codex-integration/codex-home-owner-zeroed.test.ts, tests/clients/client-orphan-stale-pending.test.ts | red against origin/dev, green after |
| structure/codex-home.md, structure/runtime.md, docs-site guides/remote-link.md (+ es) | contract text |

## Review

Terra (gpt-6.1-terra xhigh), four rounds, then CodeRabbit. Round 1 rejected an earlier design that renamed the
zeroed journal aside: a race could strand another writer's journal and let a concurrent gate
see the path empty. Round 2 rejected a marker age sampled before L. Both were replaced by the
designs above. Recovery also probes the link apply lock, which a link connect of any version holds
throughout, so a suspended pre-A link connect is excluded. Accepted residual: a pre-A hub-transport
connect suspended for over an hour is not excluded. Its next stage fails its token check under L
with `client_token_changed`, but its rollback runs without an owner guard and can revert native
switches or a newer connection's Codex routing until that client reconnects (`ocx disconnect`
restores the switches). Recovery requires `--yes` and the guide asks the user to confirm no connect
or enrollment is running first.

## Checks

Focused suites above plus tests/clients/client-link-connect.test.ts,
tests/codex-integration/codex-home-owner*.test.ts, codex-journal.test.ts; `bun run typecheck`,
`bun run test:changed`, `bun run structure:check`, `bun run privacy:scan`, test-layout guards.
Windows-native focused runs and the 12,755-byte reproduction on the reporting machine.
