# Keep the previous version until the update proves healthy

An npm update moves the previous package to `.ocx-backup-<timestamp>` and puts the new one in its
place. The Node launcher deleted that backup on the next `ocx` command, before Bun started, as soon
as the new files looked complete. The updater runs such commands itself, so a version that crashed
on startup left nothing to go back to. After this change the backup stays until a proxy started
from the new tree serves, and the updater puts the previous version back when its own restart fails.
The troubleshooting page already promised this behavior.

## Loop

| Field | Content |
| --- | --- |
| Archetype | satisfy-spec, one work phase, class C4 |
| Trigger | pre-release safety request for the npm updater |
| Goal | an update whose new version does not start ends on the previous version, or at least keeps it on disk |
| Non-goals | pnpm and Bun-global updates, Desktop updates, pre-existing staging leftovers, any merge or release |
| Verifier | `bun test tests/update/ tests/cli/ocx-launcher*` plus typecheck, structure, privacy and layout guards |
| Stop | pull request open against `dev` with an independent audit and no open P0/P1 |
| Memory | this file |
| Outcomes | DONE with the pull request; BLOCKED when a required check cannot run |
| Escalation | a change to update authority or lease ownership rules |
| Bounds | none stated; host limits apply. Writes stay in this worktree and its branch |

## Baseline

`tests/update/update-backup-health.test.ts` on unmodified `bff45bea7a` gave 0 pass, 2 fail (exit 1).
One case runs the real swap and then the boot probe. The other runs the real launcher over a CLI that
exits 41. Both found the backup already deleted.

## Decisions

| ID | Decision | Reason |
| --- | --- | --- |
| D1 | `bootRestoreProbe` never deletes a backup of a complete live tree; it answers `retained` | files on disk say nothing about startup |
| D1a | A restore renames the broken tree aside and renames it back on failure. The launcher skips the probe while an updater holds the update mutex | deleting first could destroy a tree that another process just restored |
| D1b | Every backup container records the version its swap installed, before the first rename. The swap is open until it is confirmed healthy or cancelled by another version on disk. Only an open swap, or a container without a record from an older updater, is ever restored. An unreadable record is neither restored nor deleted | a manual `npm install -g` and a confirmed version must not be undone; a full disk must move no folder |
| D2 | The serving npm-installed proxy removes the backups after it answered its own `/healthz` with its own PID and version for three checks, five seconds apart. Each check reads the runtime record for its own PID, and removal is asynchronous | every start path, connected clients included, ends in that process; deleting a dependency tree must not stall it |
| D3 | It removes only the backups that existed when it started, and only while the package on disk still has its version | a later update must not lose its backup to an older process |
| D4 | `opencodex/package.json` goes first when a backup is removed. If that fails the backup stays whole | every restore path requires that file |
| D5 | After a swap the oldest restorable backup and the new one remain | the oldest predates every unproven update; disk use stays bounded without a healthy boot |
| D6 | The npm updater considers a rollback only when its own direct start missed the 30 s deadline. It waits up to 30 s more for that process to exit or answer. On POSIX it then terminates its own process group. Only an exited start with a dead endpoint qualifies | an exited child is visible only after the event loop runs; a live, foreign or unknown endpoint is not proof of failure |
| D7 | Under the ownership lease, a managed service is stopped first through the previous version's launcher, judged by the same decision as the stop before an update. Home, owner identity, supervision and a dead endpoint are checked before that stop and again before the first rename. If the rollback is refused after the stop, the installed version's service is started again | a service manager would otherwise respawn the new version during the swap |
| D8 | Before the swap the staged version must be able to answer its own service-home probe, when it declares one and this install could answer it. Two attempts | after a swap a broken Bun or module tree makes that probe refuse for good, which would also block the rollback |

An architect review and an independent plan audit asked for D1a, D1b, the service stop, exit detection,
endpoint discovery, asynchronous removal and the staged probe. All are folded in. The owner check
compares owner identity instead of the state revision, because a service repair writes that state.

## Files

- `src/update/transactional-install.mjs`: D1, D1a, D1b, D5 and the D8 hook.
- `src/update/update-rollback.mjs` (new, with `.d.mts`): the rollback swap and waiting for the failed start.
- `src/update/backup-confirmation.ts` (new): D2 and D3 timer. `src/cli/index.ts` starts it once in `handleStart`, before the connected-client branch.
- `bin/ocx.mjs`: D6, D7, D8 wiring, then shim, tray and runtime restart with the restored version. Exit stays 1 and the orchestrated outcome is `failed` with `rollbackPerformed: true`.
- `tests/update/`: new cases, two old cases that asserted deletion on file presence now assert retention.
- `tests/helpers/update-*`: reviewed import and primitive tables.
- `structure/ops/update-supervised-recovery.md` and the troubleshooting page.

## Acceptance

| Path | How it is triggered | Observable result |
| --- | --- | --- |
| retained | swap, then boot probe; real launcher with a crashing CLI | backup still holds 1.0.0 |
| confirmed | proxy identity matches for three checks | backups and recovery marker gone |
| not confirmed | wrong PID, wrong version, unreachable, package replaced, new backup | backup kept |
| bounded | three updates without a healthy boot | two backups |
| rolled back | updater's direct start exits, endpoint dead | live tree is 1.0.0, no backup container, restart requested, exit 1 |
| rollback refused | live or unknown endpoint, running process, changed owner, broken backup, locked tree | new tree stays, backup kept, message names it |
| service not stopped | stop fails or leaves records | no swap, backup kept |
| cancelled | a third version on disk, complete or broken | swap closed, package folder untouched |
| closed | confirmed version, backup could not be deleted, Bun missing | no restore |
| record not written | `ENOSPC` | no rename, no container |
| double fault | both renames fail | recovery marker written |
| staged version cannot run | its probe answers unknown twice | live tree never moved |

## Limits

- On Windows a start that hangs without exiting is not terminated, so it is not rolled back. The backup stays.
- A version that answers once and crashes later keeps its backup but is not rolled back. The same holds when the dashboard worker restarts the proxy again after a successful update.
- A package-only update starts nothing, so it only keeps the backup.
- The Windows service wrapper restores a backup when the live launcher or Bun is missing, and does not read the swap record. A manual `npm install -g` under a running service can meet it while a backup is kept; the guidance to stop the proxy first still applies.
- There is no update-wide journal and no copy of the previous version after confirmation. Both belong to a later unit, which can take over the per-swap record.
- A home refusal ends the attempt for good, as before. The backup stays.
- An update driven by an older release has no rollback, but the new launcher keeps its backup.
