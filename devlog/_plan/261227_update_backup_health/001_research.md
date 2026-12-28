# What the npm update path did before the change

Read at `bff45bea7a`. Paths and line numbers refer to that commit.

| Question | Finding | Where |
| --- | --- | --- |
| Who deleted the backup? | `bootRestoreProbe`, once the live tree passed the file checks | `src/update/transactional-install.mjs:900-909` |
| When does it run? | In the Node launcher before Bun starts, for almost every `ocx` command. The updater's own `service repair`, `start` and `status` children go through it too | `bin/ocx.mjs:1648-1657` |
| Did anything roll back after a failed restart? | No. The updater printed the failure and exited 1 | `bin/ocx.mjs:1336-1353` |
| What does a failed direct start look like to the updater? | `false` after 30 s of synchronous polling. The child's exit is not visible until the event loop runs | `bin/ocx.mjs:623-634` |
| Who else starts the new version? | launchd, systemd and the Windows wrapper keep respawning it | `src/service/launchd.ts:80`, `src/service/systemd.ts:127`, `src/service/windows-taskxml.ts:128-171` |
| Who else restores a backup? | The Windows service wrapper, when the live package has no usable launcher. It requires `package.json` in the backup | `src/service/windows-taskxml.ts:221-237` |
| Does a connected client answer `/healthz` with its PID and version? | Yes | `src/client/machine-listener.ts:224-228` |
| Does a service repair change the ownership record? | It rewrites the state, which raises the revision, so only the owner identity can be compared afterwards | `src/service/state.ts:550` |
| What did users read? | That the backup is removed after the new version starts healthy and restored if it does not | `docs-site/src/content/docs/troubleshooting/update-failed.md:125` |

## Lanes

| Question | Handle | Answer |
| --- | --- | --- |
| Does the design cover every responsibility? | explorer 01a2b708-2ab8-7fe1-89ee-2a3626826c05 | No: service shutdown, exit detection, endpoint discovery and a stronger staged check were missing |
| Can the plan lose data or race another process? | explorer 01a2b708-2ad4-7663-a495-f3406537c34c | Yes, in four ways, all folded into the plan |

## Sources

- `src/update/transactional-install.mjs:900` opened 2026-12-27
- `bin/ocx.mjs:1648` opened 2026-12-27
- `src/service/windows-taskxml.ts:221` opened 2026-12-27

## Alternatives

- Keep the current behavior: a version that crashes on startup leaves nothing to restore.
- Let the updater delete the backup after its own health check: misses package-only updates and later starts, so the serving proxy does it.
- Count failed starts in the launcher and restore after a few: service managers start Bun without the launcher, and `start` also exits non-zero for a busy port.

## Decisions changed

- The rollback stops a managed service first.
- The boot restore renames instead of deleting.
- The staged check runs the service-home probe instead of `bun --version`.
