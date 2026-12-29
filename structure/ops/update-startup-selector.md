# Update Startup Selector

What runs before the launch line of a background service when an npm update was interrupted. The journal, its lock and the
launcher's own recovery belong to [Update Supervised Recovery](update-supervised-recovery.md).

`src/update/selector.mjs` finishes an npm update that lost its owner, before the service's own launch line
runs. It is written to run as a copy at `OPENCODEX_HOME/update/selector.mjs`, because the installation folder
itself may be missing at that moment, so it imports only Node and Bun builtins. `src/update/selector-install.mjs` writes
the copy: `ocx service install` and `repair` do, and so does an npm update before it moves a folder. That update
also prints the `repair` command, or that the copy failed. `src/service/startup-selector.ts` puts the call in front of the launch line
of launchd and systemd, and `src/service/windows-taskxml.ts` puts it at the start of each round of the wrapper. The
launch line itself stays as it was, because v2.100.38 recognizes a service by that text. Only an npm installation gets
the call. The wrapper forms with a Desktop runtime have none, and neither has the optional WinSW service
(`ocx service install --native`), whose definition starts Bun directly. After an interrupted swap that one needs the
`repair` command below.

The package wrapper of Windows also keeps its own fallback, `:restore_backup`, for a package folder that is still missing after
the selector. It puts nothing back while a state restore is unfinished or cannot be ruled out. Otherwise it waits five
seconds for an updater between its two renames and then puts the kept version back, without asking whether that updater
is still alive. A folder that came back meanwhile is never replaced.

## The call

The call tries the installed Bun, a Bun under `.ocx-lkg-*` or `.ocx-backup-*` and a recorded Node in that order. The
install state keeps that Node, so a repair from another shell does not change the definition. None of these programs sees
the service token or the outbound proxy settings. On Linux and Windows the messages go to the service log, on macOS to
the same file through launchd.

Comparisons with a loaded launchd job look for the launch line alone, so a job from before the selector is still
recognized. `ocx service repair` adds the call, because the rendered definition differs.

## Rules

- **Records.** It reads `update/journal.json` (schema 1, kind `update`) and takes `update/journal.lock` for every
  write, which compares the attempt and the revision. A record of another kind, schema, phase or installation is left
  byte for byte, and so is a lock or claim in a format `activation-journal.mjs` does not know. The home itself may be
  a link and stands for the folder it leads to. A link below it or in the path of a package folder stops the selector.
  So does a folder that another user owns or that everybody can write to, unless it is a parent folder with the sticky
  bit. A group-writable npm prefix is fine.
- **A dead lock.** The process that removes one publishes a claim first. A claim whose process died as well stays
  until that lock is gone, because its path could belong to a new claim at any moment. The next claim is for the token
  of the dead one instead, and steps back when any other live claim shows up. A claim without a start identity comes
  from Node on macOS or Windows. There, and only there, an unused PID releases it. An unpublished claim without a
  readable `claim.json` is kept and ignored. A claim that can be read and is wrong keeps the lock taken. That means 75
  when the installation folder is empty, and while the proof of a prepared rollback or an unfinished state restore stands.
  Any other installed version starts.
- **Owner.** An update of the launcher belongs to whoever holds the lock, and its record names nobody until the controller of the
  [boot probation](update-boot-probation.md) watches it. A rollback that
  the selector took over names its owner in the record as well. Only an owner proven gone is replaced: its PID is unused,
  or now belongs to a process with another creation identity, in the same PID space. While another process holds the lock
  the selector steps aside. A living owner in the record gets the start recorded. While a state
  restore of that owner is unfinished it writes nothing at all. Node on macOS cannot read its own creation identity,
  so there it takes no update over and runs the selector again under a Bun of the installation.
- **What it does alone.** It puts the previous version into an empty slot, when the journal is still `activating` and
  the new version was never started, or when a rollback was prepared. `rollbackPrepared` with the owner's epoch says so.
  The owner writes that field after it stopped the runtime, drained credentials and restored state. It counts only when
  the new version is still parked in `.ocx-failed-<attempt>` or the slot was already empty, because a version that stayed
  in the slot may have run since. The rollback of the launcher does not write that field. There the step `before-park`,
  `parked` or `resume-restore` says the same, together with a finished state restore, or none required, and the recorded new
  version in `.ocx-failed-<attempt>`. With `resume-restore` that folder may be missing, because the slot was empty
  before. While any state restore in the home is unfinished, nothing is put back. Folders are recognized as
  `observedInstallIdentity` does it, without the device number, which can change with a reboot. The
  version on disk wins over the journal: a version neither side recorded was installed by hand, so the update is
  cancelled and the folder stays.
- **After a finished state restore.** When the new version is still in place, it starts again and the attempt ends as
  `recovery_required`. That includes `package-kept`, also when there was no state to restore. The new version may write state that the previous one cannot read,
  and a finished restore is not repeated, so no later start may go on with that rollback.
- **Left to the launcher.** A systemd unit can run an `ocx` from the `PATH` as its launch line, and the call then names it with
  `--launcher`. When it leads to `bin/ocx.mjs` of this very installation, and that version can recover an update, it finishes a
  rollback or a state restore itself, or refuses to start. Then the selector leaves both cases untouched and exits 0. The `ocx` of another installation and the shim of a version manager do not count, so the usual rules apply. It still fills an empty folder. The adoption of an older `.ocx-backup-*` keeps its phase, because only the launcher finishes
  it. Records of Bun and pnpm are left alone. With a version in place the selector removes `.ocx-restore`.
- **Proof of its own.** Before a rollback moves a folder, also after the hook agreed, the selector checks that no
  process in `ocx.pid` or `runtime-port.json` runs and that the recorded port, the configured one and the one in the service definition are closed. The call names
  that last one with `--port`, and `service-state.json` keeps it for a repair by hand. A service whose port nobody recorded
  counts as running there. Loopback
  means IPv4 and IPv6, a wildcard means every address of the machine, and a name means all its addresses. For a
  wildcard the selector reads the listening ports from `/proc/net/tcp` or `netstat`, and dials every interface on
  macOS. `ocx.pid` holds a bare number, so any process that has it now counts, and the message says which file to
  delete when it is another program. Whatever the selector cannot read or prove counts as running, a configured port 0
  included. Then nothing moves and the exit code is 75. A swap interrupted between its two renames needs neither this
  nor `rollbackPrepared`, because its new version never ran.
- **What it cannot find.** A proxy that somebody started by hand, on a port that neither a record nor the configuration
  nor the service definition names, and without a PID record. Nothing points to such a process, so a rollback can go
  ahead while it runs.
- **What needs the hook.** Moving a new version that could still run, and finishing a state restore, belong to the
  injected `prepareRollback` hook, which also holds the ownership lease meanwhile. No hook exists yet, so these cases
  move nothing.
- **Closed or missing journal.** Nothing is ever restored, however broken the folder looks: a manual install may be
  running.
- **Unknown journal.** It stays as it is and the launch line runs.
- **Unfinished state restore.** It belongs to the home. While one is unfinished or cannot be ruled out, every start ends
  with 75 and nothing is written, whatever the journal says or whether there is one. The updater refuses such a start as
  well (`interruptedRestoreRefusal`), but an older version in the slot does not know that rule. The one exception is a
  launch line that runs the launcher of this installation, see "Left to the launcher": that one refuses by itself. Only an open update waits
  for its own restore.
- **Exit codes.** 0 runs the launch line. Every error, a full disk included, ends with 0 and without a further move,
  unless a state restore in the home is unfinished or cannot be ruled out, or the new version is in place while a dead owner's
  proof of a rollback still stands. That proof has to be cleared before the new version may write anything. A move that
  fails halfway never leaves the slot emptier than before. 75 replaces the launch line by `update/safe-mode.mjs`, or
  by nothing while that file does not exist. It means that no usable version is left, that a state restore is
  unfinished, that a prepared rollback found the proxy still running, or that an empty slot has no proof that the
  state fits the previous version. Before it returns 0, the selector waits for a running state restore as long as it
  has time. Only a finished fence and receipt with the id of that same restore end the wait.
- **Time.** The started process only supervises a worker and gives up after 20 seconds, even when the worker is stuck
  in a system call. The worker starts no change after 17 seconds. It reports an unfinished state restore or a standing
  `rollbackPrepared` at once, so that a worker that is stopped or crashes after that means 75 as well.
- **Start counts.** The launch line creates `OCX_START_ID` for the selector and the started process. The selector adds a
  row to `startAttempts` with what was in the slot. Its `at` is the uptime in seconds, while the launcher writes the time
  of day in milliseconds. It also names the boot, because an uptime says nothing about
  another one. Its own rows of the last ten minutes of this boot count against the
  version they started. Rows of the launcher are kept and not counted. `settleStartAttempts` lets a process mark its own
  row as settled. The row stays, because an update without any counts as never started. Nothing calls it yet, so no
  definition passes `--act-on-start-failures`.
- **By hand.** `node <home>/update/selector.mjs repair` does the same for an installation without a service. It exits
  1 when it could not finish.

## Coverage

`tests/update/update-selector.test.ts` covers each decision, a full disk and the lock.
`tests/update/update-selector-landed.test.ts` kills the real updater at every write, sync and rename of a swap and of a
rollback, lets the selector go on, and reads each record with the updater's own modules.
`tests/service/service-startup-selector.test.ts` and `tests/windows/windows-wrapper-selector.test.ts` cover the three
service definitions and run their launch lines.
`tests/update/update-selector-process.test.ts` runs a copy outside the repository under Node and Bun, kills it at every
write, sync and rename, and runs the generated shell line.
