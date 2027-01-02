# Update Supervised Recovery

How `ocx update` and the dashboard update worker hand a managed proxy back to its service manager
when the post-update service refresh does not (#7043). The lease rules and the refresh itself are owned by
[Background Service And Sidecars](service-and-sidecars.md); this page owns only what happens after
that refresh fails or leaves a non-viable manager.

## Activation journal and LKG primitives

`src/update/activation-journal.mjs` owns the journal contract used by the update and
future engine-switch lanes. The update journal is `<OPENCODEX_HOME>/update/journal.json` with schema
1 and `kind: "update"`; the engine lane uses the separate `engine-switch.json` path. Reads are
bounded and preserve unknown or malformed bytes exactly, so an older launcher refuses a new update
without rewriting state and startup can continue. Known records carry absolute roots, an attempt and
revision, and are accepted only when `to.root` remains inside the selected installation scope.

Journal mutation requires the same exclusive PID, process-start identity and owner-scope lock for CAS transitions,
cancellation and recovery archival. A live owner is never stolen by age. A dead owner may be taken over only after
positive process-death evidence and an ABA-safe reread. The lock and every pre-move journal write are durable before a
directory rename is attempted. A failed pre-move write therefore performs zero directory moves. Once a move has happened,
a journal I/O failure starts no new step and deletes no version that was live. The staging folder of the download is not
one of those and goes. There is one exception to leaving the directories alone. If the failure left the live path empty,
no launcher could run the reconciliation, so the package that was just moved away goes back. The next start continues from
there. An updater killed while claiming takeover leaves a claim that names the lock generation. A later claimant proves
its owner dead and claims the next one. A temporary claim without a readable record is what a kill before publication
leaves. It blocks nobody. A readable but inconsistent claim refuses. `clearAbandonedActivationClaim` removes a proven dead
claim that no lock refers to.

Rollback uses `src/update/lkg.mjs` naming and predicates. Failed attempts use `.ocx-failed-<attempt>` and last-known-good
trees use `.ocx-lkg-<version>` with an attempt suffix only when the plain name collides. A legacy `.ocx-backup-*` is
promoted after service-definition registration, or without a service after healthy answers. Automatic rollback requires
this installation's journal to be in `activating`, `swapped`, `probation` or `rolling_back`. Before parking a live tree
and again before restoring an old tree, the module rechecks observed identities. During the intermediate state the
destination must remain absent and the parked tree must still match `journal.to`. An external manual install cancels
without overwriting that version. Each move rechecks destination absence immediately before invoking the native rename.
The remaining check-versus-rename interval against an uncooperative installer is a residual TOCTOU window and is
documented as such. A failed cancellation write returns pending reconciliation and preserves the post-park layout.

### Phases and owner

The updater process that performs the installation owns the lock from admission until its result is durable.
`openLauncherActivation` in `src/update/launcher-update-flow.mjs` admits npm updates and `openManagedActivation` in
`src/update/managed-activation.mjs` admits Bun and pnpm updates. Both run under the update mutex, after the previous
installer was proven gone and before the proxy is stopped or anything is downloaded. A second `ocx update` therefore stops
first and prints the remaining time.

| Phase | Meaning | A start that finds it abandoned |
| --- | --- | --- |
| `pre_snapshot`, `pre_spawn` | Admitted, then the installer may run. The live package is unchanged | Cancels the attempt |
| `activating` | The two renames of the swap | Cancels if the previous package is live, continues if the new one is. For a vacant path see below |
| `swapped`, `probation` | The new package is live and unproven | Keeps it if complete and records a start attempt, otherwise rolls back |
| `installed_pending_verification` | Serving was observed, the files are being checked again | Keeps it if complete, otherwise rolls back. The serving proxy commits |
| `verified_committed` | The files were verified | Finishes the commit, or rolls back if the files were damaged since |
| `rolling_back` | User state first, then the package files | Finishes the rollback |
| `committed`, `closed`, `cancelled`, `recovery_required` | Final. The next attempt archives the record | Starts the installed package and moves nothing |

**The interval between the two renames.** Node cannot exchange two directories in one step. All slow and durable work,
including the snapshot mark, therefore precedes the first rename, and the directory entries are synced after the second.
If the second rename fails, the updater puts the previous package back. If that fails as well, it tries the new one again
and continues with it. A rollback does the same with its two packages, but never puts a damaged one back. If the process
or the machine stops in between, the live path is empty and nothing in the package can repair it. The Windows service
wrapper is outside the package. Before the first rename the updater writes the name of the `.ocx-lkg-*` folder to put back
into `.ocx-restore` beside the package, and it removes that file once a package is live again. When the package folder is
missing, the wrapper waits five seconds, renames the folder with exactly that name, which fails if a package came back,
and removes the file. It runs nothing from it, because the wrapper holds the service token, so this also works for an
adopted older version. Without the file nothing was interrupted, and an uninstalled package does not come back. Nothing is
put back while a state restore in the home is unfinished or cannot be ruled out. A wrapper that an older version registered
knows only `.ocx-backup-*` and cannot repair this interval. The next `ocx service install` or `repair` replaces it. An update does that only when it manages the service, so the older wrapper
stays after an update of the package alone or by hand, and after one that stopped early. With a journal present the
wrapper never uses a `.ocx-backup-*` folder. The wrapper of a Desktop runtime has no package and keeps the exact text of
v2.100.38, by which `src/service-manager-probe.ts` recognizes an installed one. A
service installed or repaired since then first runs its [startup selector](update-startup-selector.md), which repairs the
same interval on every platform. Without one the `repair` command that the updater prints does it. After a reinstallation with npm the next start cancels the attempt and keeps that installation.

The launcher has to load before it can repair anything. `src/update/launcher-modules.mjs` follows its static imports, and
a package that lacks one of those files, or has an empty one, is never swapped in. They are flushed before the first
rename, because npm does not do that.

One home can serve another installation later, for example after a new npm prefix or another package manager. A final
record of the earlier one is archived like any other, and so is an unfinished one whose package folders are gone. While
its package is still there, an unfinished record refuses the update and the message names the folder and what settles it:
a start for npm, another update for Bun and pnpm, which no start repairs.

A new `ocx update` that finds an abandoned, complete `swapped`, `probation` or `installed_pending_verification` attempt
records `recovery_required` and keeps its evidence before it starts its own. A `swapped` attempt without a start is
`cancelled` instead, because it changed no user state. `snapshot` is fixed when the attempt is admitted and is always
`backups/update-<attempt>` in the same home. An attempt without permission over user state records `snapshotPolicy:
"not-required"`. `startAttempts` holds `{ id, at, slot }` entries, the first and the latest 31, so its length is no count.
`rollbackPrepared` holds an owner epoch. The [startup selector](update-startup-selector.md) explains both.

`runLauncherUpdateStartup` runs in `bin/ocx.mjs` before Bun is resolved. `start` and `service install|repair|start` settle
an abandoned attempt and may enter probation. All other commands do neither and move or remove no package. Children of a
running updater, also of an older one, pass when their parent holds the update mutex. During a rollback they wait. If only
the package move failed (step `package-kept`), the updater ends the rollback as `recovery_required` before it starts the
complete new version, which may then write new state. An unreadable journal, a lock whose owner is unknown and a recovery
that cannot finish refuse the start with exit code 10. An unknown, malformed or oversized journal refuses only a new
update. A final or missing journal never restores a `.ocx-lkg-*` package, so a missing Bun binary is downloaded again.

An interrupted state restore belongs to the home. It is finished before any command that uses the home, or the command is
refused, whichever installation or journal it came from. `ocx update` settles it before it plans. A plan alone changes
nothing, so it reports `plan-unavailable` instead. Only help and version output, and `ocx stop` or `ocx service stop` while
a proxy or an updater still runs, go ahead without it. `ocx status` and `ocx service status` finish it when they can.
Otherwise they still answer, with a warning that settings from before and after the update may be mixed. When a restore
fails or its record cannot be read, the refusal names the folder with both copies of the files, as it does for the other
install methods. `ocx system codex-cli-update` repairs nothing and refuses. A version installed by hand stays, and the
restore still finishes. A command that the npm launcher hands to a configured Desktop CLI follows the same rule before the
handoff. The npm package is left alone then.

Services can start Bun without `bin/ocx.mjs`. The [startup selector](update-startup-selector.md) covers those that have one.

Bun and pnpm replace their own package trees, so their records admit, exclude and record an update but keep no previous
package. Their `from.root` equals `to.root`, `manager` names the package manager, and `activeRoot` names the verified
path, which pnpm may change. The npm startup check never acts on them. `ocx update` closes them even when up to date.

The home is resolved to its real path once per operation (`activationHome`), so a home that is itself a link works and the
journal names the same directory as the snapshot. Before the proxy is stopped, an update refuses links in the `update`
folder of the home. One that takes a snapshot also refuses linked state files such as `config.json`; Bun, pnpm and
package-only updates take none. The home, the package folder and pnpm's group, store and bin folders are refused if one is
world-writable or owned by neither root nor the current account. Links to pnpm folders are followed while each folder that
holds one passes this check. Group-writable folders are normal and accepted. The Codex home is exempt: WSL shows one on a
Windows drive as writable.

### Previous versions and snapshots

One previous npm version remains after a commit. The journal lists in `previousTrees` every `.ocx-lkg-*` and
`.ocx-failed-*` folder that earlier attempts left. A commit removes them after the new predecessor and the live package
were verified. A rollback removes only older rejected versions, so one stays for inspection. A folder whose inode differs
from the journal is left alone. The serving proxy deletes in the background, after it gave the folder a
`.ocx-removing-<id>` name under the lock. The updater never commits. An answer on the port may come from another proxy, so
the new proxy confirms the attempt itself, with its own PID and version. An update that nothing starts stays `swapped`,
and the first proxy that serves commits it. If another update comes before that, the version that served last stays in
`previousTrees` until a later one has served. File identity compares the inode and the later modification time of the
folder and its `package.json`, with version and completeness. The device number can change with a new mount.

An updater without a journal, 2.100.38 or older, leaves `.ocx-backup-<timestamp>`. `src/update/legacy-promotion.mjs` adopts
the newest one as `.ocx-lkg-<version>` if it is complete and its record, if it has one, can be read. It never goes past a
newer backup to an older one. With a service, `ocx service install` and `ocx service repair` do that after they verified
the registration, because the older Windows wrapper looks for the previous name. Without a service, the new proxy does it
after three healthy answers. If the adoption is killed before its rename, the next start finishes it. A confirmed journaled
update removes every older backup whose record it can read. `legacySnapshot` in the journal names the state snapshot of
that older update. It is not restored: the adopted version returns only if it can read the state as it is.

A snapshot follows its attempt. The latest `rolled_back` snapshot stays until a later attempt commits or rolls back. A
`recovery_required` snapshot, an unsettled one and an interrupted restore are never removed automatically. A commit of
an npm update with its own snapshot retires the one of a version rejected before it. A committed snapshot follows the
U-06 rules, which keep the latest one. After a kill behind the final record, the next start or update settles it.

An attempt that is cancelled before any package moved needs no snapshot, so its copies of user state go at once. The
journal has to rule out a rename: the attempt was still in `pre_snapshot` or `pre_spawn`, or it was in `activating` with
the previous package live, the kept folder absent and no swap mark in the snapshot. The cancelled record then has the step
`before-first-rename`. Without that proof the snapshot stays until the next update begins its own, since no recovery reads
a cancelled one. A removal marks the fence `incomplete` before it deletes the copies, so a kill in the middle blocks no
start and the next update finishes it. A rollback restores the state before it moves a package. If that fails, it moves
nothing and reports `state-restore`, the fence records the failure, and the next start tries both again. A package that
vanished after the swap also comes back only after its state.

## Manager first

For matching service homes, both `ocx update` lanes, the npm launcher in `bin/ocx.mjs` and the Bun updater in
`src/update/index.ts`, ask the manager to restart the job it already holds before any detached
start, through the plain synchronous ESM in `src/update/supervised-recovery.mjs`: launchd with
`launchctl kickstart -k gui/<uid>/com.opencodex.proxy`, the systemd user manager with
`systemctl --user restart opencodex-proxy`. The call runs unleased, like the refresh, because the
manager's child cannot join the update lease (#5760). Other platforms have no such manager here
and go straight to the fallback below.

A restart counts as recovery only when the serving runtime record answers on the captured port and
its PID is the manager's main PID (`launchctl print` `pid =`, systemd `MainPID`) or that PID's
direct child: the job execs the Node launcher, which runs the Bun proxy as its child. Anything else
is a failure with a stated reason, never an exception.
A record that still names the pre-restart process is ignored, so an old proxy answering during
shutdown cannot pass as the restarted one.

A restart whose client times out is `unsettled`: the manager's queued job can still complete, so
the lanes keep polling until the recovery deadline and, if supervision is still unproven, start no
competing proxy, print that the manager is still restarting, and exit non-zero. Failed-update
recovery in `src/update/index.ts` re-plans ownership after the unleased refresh and restarts the
manager's job only when that plan still names the service.

## The unsupervised fallback

Before the Windows npm/pnpm launcher starts a detached fallback for a failed or unconfirmed service
refresh, it probes the captured host and port. A live proxy, a foreign HTTP service or an
indeterminate answer returns `unsettled` without a detached start. After a direct start, the
port in the runtime record must match the captured port and the captured endpoint must answer.

When a detached fallback proceeds, the updater starts the proxy directly to restore connectivity.
That outcome is never reported as full recovery: the updater prints an UNSUPERVISED warning that names the port and `ocx service repair`, and the
update exits non-zero. Failed-update recovery of a managed install in `src/update/index.ts` asks
the manager the same way before its direct fallback; that path already exits non-zero.
An ownership veto at the direct start (Desktop or another owner claimed the runtime meanwhile) is
the correct outcome and is not reported as unsupervised.
Home-authority refusal is a separate `refused` outcome: both launchers print static service-status
guidance, start no proxy, and fail the successful-update fallback with a non-zero exit. The Bun
fallback preserves that outcome rather than treating it as an ownership veto. Direct recovery
callers also preserve these outcomes when a service disappears: `true` and ordinary `vetoed`
complete foreground recovery successfully; `false` and `refused` fail. A managed fallback that
actually starts remains UNSUPERVISED and fails. The Node foreground caller explicitly fails a
home check after shim or tray work rather than falling through to success.
Direct recovery checks homes after lease acquisition and again after ownership inspection; service repair checks
homes and service permission in its caller after the last awaited ownership or recovery plan.

## Previous npm version

The npm swap runs in `src/update/transactional-install.mjs` and keeps the previous package as
`.ocx-lkg-<version>` under the phases above. File checks decide the swap; only a running proxy decides whether
the previous package is still needed.

- **Older backups.** A release without the activation journal moved the previous package to
  `.ocx-backup-<timestamp>/opencodex` beside the live one. This version makes no such backup. The next two points
  and `src/update/legacy-promotion.mjs` say what it does with one that it finds.
- **Retention.** `bootRestoreProbe` runs in the launcher before Bun starts and only when no usable journal
  exists. It never deletes the backup of a complete live tree and is skipped while an updater holds the mutex.
- **Swap state.** The older updater recorded the version that replaced the backup in `.ocx-swap.json` inside it.
  The swap is open until `.ocx-swap-closed` exists. That file is synced, and so is its directory entry except on Windows. A broken or missing tree is restored only while the newest swap is open,
  by renames that can be undone. If the version on disk is neither side of the swap, someone installed
  it by hand: the swap is cancelled and the package folder is not touched. A container without a record,
  or with an empty one, stays restorable: an older updater made it. With or without a record, a backup replaces a package folder
  only if that package was unpacked before the backup folder was made. A package installed by hand is newer and stays,
  even if it has the same version or is incomplete. File times cannot rule out a package that somebody prepared before the update
  and moved into place later, so the replaced folder is kept as `.ocx-failed-<id>` and the launcher names it. The Windows
  wrapper cannot compare times. It restores only when the package folder is missing, which is what an interrupted swap leaves. A record this version cannot read is neither
  restored nor deleted, and the launcher names the backup when the live tree is broken. A proxy that
  may not write the package folder cannot settle the swap; it warns that the owner has to delete the
  backup.
- **Confirmation.** `src/update/backup-confirmation.ts` runs in every npm-installed proxy, connected
  clients included. It binds the attempt found at startup. After three consecutive `/healthz` answers with
  its own PID and version, five seconds apart, it commits that attempt, provided the package on disk still has
  its version. A busy activation lock delays the commit. It removes no backup without a journal.
- **Bound.** An older updater left at most two backups. The first confirmed journaled update removes those it can read.
- **State formats.** The staged version must be able to read the data of the active home. The check is
  in `src/update/state-compatibility.mjs` and follows the
  [update contract](../state-formats.md#update-contract). A data store added after the contract
  that the staged version does not know stops the swap only past format 1. The check runs before any code of the staged version
  and before the proxy stops, and again before the swap. A refusal is the `compatibility` phase: the stage is removed, the live package
  and the home are unchanged, a stopped proxy is recovered, and the output names the stores and
  formats without offering an install command.
- **Staged check.** Before the proxy stops the staged version must answer its own service-home probe when it
  declares one. After the swap that probe authorizes every restart, and one refusal is final, so a
  broken Bun or module tree could otherwise be neither started nor rolled back.
- **Rollback.** When the updater's own direct start of the new version misses its deadline,
  `bin/ocx.mjs` waits until that process has exited or answers (`src/update/update-rollback.mjs`). A
  start that does neither is terminated on POSIX, where it leads its own process group; on Windows it
  is left running and nothing is rolled back. Under the ownership lease the updater then requires the
  same home and owner identity, no Desktop supervision and a dead endpoint. A direct start can also
  exit because a managed proxy already serves, so this comes before anything is stopped. It stops the
  Windows tray, which may not be running afterwards, and a managed service through the previous
  version's launcher, judged by `decidePostStopUpdate`. It repeats the check, requires that the package
  on disk is still the one this swap installed, restores the user state, moves the rejected package to
  `.ocx-failed-<attempt>` and the previous one back, and restarts it. The comparison covers the version and the identity
  of the folder, so a hand reinstall of the same version during the wait stays. A refusal after the stop starts the
  installed version's service again, except after a home refusal, which is final for the attempt. The update exits 1 and an orchestrated outcome is `failed` with `rollbackPerformed`. Any
  refusal keeps both packages and prints where the previous one is.

A version that answers once and crashes later, a package-only update and a second restart by the
dashboard worker are not rolled back; the previous package stays. The Windows service wrapper does not read
`.ocx-swap.json`, so a manual `npm install -g` still has to stop the service first. tests/update/update-backup-health.test.ts
covers older backups, their adoption and the confirmation, tests/update/npm-activation.test.ts the swap and its
reversal. tests/update/update-rollback-launcher.test.ts
runs the published launcher over real proxies and drives the managed-service rollback and its refusals.

## Service home authority

`src/update/mutation-guard.mjs` supplies the synchronous `authorizeMutation(kind)` attached
to each update home policy. Its guarded primitive adapters first recursively copy every argument
into inert data: arrays by index, and own enumerable object properties read once into fresh
null-prototype records, discarding inherited properties (including Node's special env prototype).
Accessors and Proxy traps run during this copy. Cycles and functions in data are rejected.
The adapter then invokes the same latched synchronous gate
and dispatches the primitive with only those copies, without an await or preparation in between.
Node, Bun and the dashboard worker use this boundary for runtime, service, tray, shim, package
mutations and terminal success publication. `guardedRun` accepts only a trusted primitive adapter
that consumes its materialized argument list; orchestration closures are not operations.
`guardedExecFile` alone permits its documented final completion callback, which the native API
invokes on a later event. Synchronous updater/report callbacks run before their guarded leaves.
`src/update/guarded-runtime-ops.ts` owns Bun runtime state, PID, TCP and service-stop adapters;
its Windows PID kill, like `killProxy` in `src/lib/process-control.ts`, judges the target after
`taskkill` rather than by its exit code (#9704): the stop succeeds once the PID is unused (ESRCH) or
names a process whose creation identity differs from the one read before the kill, which is never
signalled again; a refused probe (EPERM) or the same live process reports the `taskkill` failure.
`src/update/guarded-tray-ops.ts` owns the dynamically loaded Windows tray adapters.
The worker prepares its latest stored job snapshot, directory and serialized payload before
the success-write adapter in `src/update/job.ts`; publishing `succeeded` without an authorizer
refuses even when reached through an ordinary job-store helper.
For a Windows npm or pnpm dashboard update, the Node launcher attaches a per-invocation marker to a checked pre-update stop refusal. The marker carries a recognized `serviceStopReason` from its own failed `ocx stop --json` child when present, the launcher's own `proxy-down=service|direct` finding only when the failed stop left a freshly proved dead endpoint, and `proxy-restored=service` when certified recovery restored and verified the previous service; without a recognized reason, `unclassified` stands in only with one of those findings. The worker renders the matching reason's fixed safe recovery step, appends the proxy-down recovery, or reports restoration and the untouched package, while keeping raw stop and installer output out of the job record ([recovery contract](service-and-sidecars.md#bun-updater-ownership-transaction)). Across all platforms and under `--update-package-only`, a delegated npm or pnpm dashboard update also carries a separate per-invocation `--ocx-dashboard-failure=<32-hex>` token stripped from `process.argv` at startup before spawning any child; on launcher refusal or installer failure (when no pre-stop marker was emitted), `bin/ocx.mjs` writes a strict single trailing stdout line `ocx-dashboard-failure/1 <token> <reason>[ proxy-restored=service|direct]` from the closed vocabulary in `src/update/update-failure-guidance.mjs`, which `src/update/job-command-summary.ts` validates and renders into `job.log` (`reason: <reason>`) and `job.error` without persisting the token or raw output.
The package updater requests the [Windows process snapshot allowance and the task-end allowance](windows-checked-stop.md#part-a-and-part-b) only for its own pre-replacement stop.
The adapter carries the same synchronous gate through the atomic writer's
`validateBeforeRename` hook, after temp preparation and before every native rename attempt,
including Windows retries. Runtime PID termination similarly authorizes each actual signal:
the POSIX grace wait cannot lend its earlier SIGTERM authority to a later SIGKILL.
Port reclaim passes its sticky gate into the termination ladder after identity preparation
and into TCP reclamation. Both Bun updater entrypoints use the update-owned
`src/update/guarded-port-reclaim.ts` adapter, which requires a synchronous gate and refuses
an omitted or invalid gate before shared reclaim I/O. Ordinary non-update reclaim callers
retain the shared helper's defaults. tests/update/update-reclaim-authorizer.test.ts covers
omission, invalid gates, denial and the stable available-port result.
Each prepared native TCP row is authorized immediately before
SetTcpEntry, after FFI loading, netstat inspection and pointer preparation. Availability
success also requires the gate to remain open. PID/runtime records and registry pointers
check after path preparation; WinSW, scheduler, scoped wrapper and tray stops carry their
gate through command preparation to dispatch. Optional leaf hooks preserve ordinary callers.
Each call obtains a fresh home observation; a refusal or throwing observation closes the
attempt permanently, including package replacement and success after a transient re-match.
Service calls additionally require `serviceAllowed`. Confirmed disappearance skips service
control while retaining authorized foreground cleanup. `package-publish` uses the package
policy and grants no runtime authority to a restricted update.

The two cleanup kinds complete only an operation already attempted: `own-child` retires the
exact still-live pinned-start ChildProcess, and `own-tray` restores only the own tray recorded
running before this update stopped it. They remain available after home refusal, never install
or refresh a tray, and never discover another runtime or service target. Transaction staging
and bounded rollback remain package-local; the Node transaction rechecks the original policy
after staging through its synchronous replacement callback before touching the live tree.

The production tray handoff checks after its module import and immediately before stopping.
Shim completion and tray installation are distinct boundaries, as are a blocking PID kill and
the next wrapper stop. Cold updates and workers without restart recheck after their final
control command before publishing success. The manager helper returns `vetoed` for an ordinary
ownership change under still-authorized homes; that skips recovery successfully. `refused`
is a home failure and an actually started unsupervised fallback remains a failure.
`src/update/job-pinned-start.ts` performs pinned-start I/O and checks after log setup, just
before spawning. Its caller passes the same latched authorizer.
`src/update/job-windows-restart.ts` receives that same authorizer at all worker call
sites. It checks service permission after backend observation and before the backend stop.
WinSW keeps its stop; Task Scheduler runs Part A of the checked Windows stop
(`guardedStopWindowsChecked`, [Windows checked service stop](windows-checked-stop.md)), whose
authorizer is the service mutation gate at entry and again before every bound-wrapper
terminate. A refusal, or any outcome other than stopped or absent, returns false, and each of
the three call sites in `src/update/job.ts` then fails the restart before reclaim or a start;
the one in front of the synchronous pinned-start preparation runs before it so its outcome can
abort.

The Node launcher, Bun updater and dashboard worker use the same transition policy in
`src/update/service-home-policy.mjs`. Their direct recovery helpers reacquire the ownership
lease themselves and recheck both home authority and runtime ownership before spawning, including
on failed-update recovery. Matching-home service refresh runs unleased; home/owner evidence is
checked again immediately before manager recovery. A distinct refusal never permits direct fallback.
If direct recovery cannot reacquire the ownership lease, both CLI lanes return failure with static
manual repair/start guidance, without inspecting owners or starting another proxy.
An initially unknown service home selects a package-only transaction: no proxy/tray stop, service
refresh, shim repair or direct start. Success prints the static refusal and manual restart guidance;
the dashboard records success with `restarted: false`. Package replacement still requires stable
durable ownership, no Desktop veto and a dead package runtime. Home evidence is rechecked before
replacement; changed authority refuses the transaction. Initial uncertainty never grants recovery
permission later, even if installing the package repairs its probe. Unresolved pending teardown
receipts, including quarantined unreadable receipts, also block package-only replacement.
Full proxy stop in both CLI lanes requires current service permission when the attempt captured
a service; a disappearing registration refuses with manual status guidance before sending stop.
Service refresh rechecks home after ownership inspection, including Bun's awaited read, before
returning an ownership veto. Home refusal remains failure; an authorized ownership veto is success.
The final CLI fallback veto and worker entry/reacquisition veto apply the same refusal precedence.
The npm transaction in `src/update/transactional-install.mjs` checks its synchronous
`mayReplacePackage` callback after staging and verification, before any live rename. The Node
launcher supplies fresh baseline-home, durable-owner, supervision and dead-liveness checks for
both synchronous and asynchronous installers. Refusal discards only this attempt's exited stage,
returns the untouched `authorize` failure phase and retains the old usable launcher. Rollback
after a swap begins remains bounded transaction cleanup. The dashboard's npm path delegates to
this guarded launcher; the Bun raw installer path is synchronous and has no awaited swap boundary.
The worker passes its restriction as `--update-package-only`; package-only-capable launchers preserve it
in both Node and Bun update paths even when their own probe matches. A package-only Bun worker
uses that guarded launcher instead of its ordinary raw package-manager command. Delegated launchers
also receive `--update-worker-home` plus `--update-worker-result`: the flag pins the worker's verified
initial home authority — all four kinds, unknown included — as the child's baseline in place of a
fresh inspection, so a service registered or removed between the worker's check and the child's run
cannot mint authority the worker never held, and a malformed or duplicated baseline fails closed
rather than falling back to inspection. A stable unknown baseline still permits the package-only
replacement. Successful package-only transactions report exit 75 instead of ordinary success. The
worker handles this restricted-success result before any tray refresh or restart, even when its own
probe still matches. Unmarked package-manager exit 75 is a failure. The raw package-manager lane
cannot carry baseline argv, so the worker rechecks home authority at the replacement boundary itself,
after the own-foreground tray handoff and before the command runs; on refusal the only side effect
is restoring that stopped tray, and on a post-replacement refusal the same restore is the only tray
action — the check runs before any shim, tray install or service refresh, never after.
Both CLI lanes restore that stopped tray only through a verified, still-present package launcher;
a tray that was not running receives no cleanup command, and refusal never installs or refreshes it.
The dashboard also carries its original home baseline into `finishGuiUpdateRestart` and the actual
restart policy through `RestartIo`, retaining it across lease acquisition and asynchronous health
checks. A registration appearing after initial absence, or a changed foreign subject, cannot become
new recovery authority. Standalone restart calls without a delegated baseline inspect their own.

The dashboard worker checks the unchanged v1 `src/update/service-home-protocol.json` plus the v2
`src/update/service-home-package-only-protocol.json`, then the delegated launcher's exact private
`__update-package-only-probe` response. The version bump fails closed in both directions: an old
worker refuses a v2 launcher whose flag it would ignore, and a v2 worker refuses a v1 launcher that
cannot enforce a pinned baseline. This separate capability probe performs no Bun resolution
or home inspection. Missing declarations, failed calls and malformed responses refuse delegation.
Keeping the original home-probe declaration and response at v1 lets already-running v1 updaters
inspect and recover after installing the new package. `src/update/job-update-home.ts` owns the
capability gate. Markers claim compatibility of trusted installed files, not tamper attestation.

### Internal Bun probes

`src/update/bun-probe-policy.mjs` anchors launcher diagnostics in the installed package's
`src/update/` directory. Bun runs the identity, plan, service-home and downgrade entries with
`--no-env-file` and a single `--config=<absolute path>` argument selecting `src/update/bun-probe.toml`.
Bun-hosted cache and liveness workers follow the same policy. A target without the dedicated
config must have no local `bunfig.toml`. The three post-update Node status reads also require
that clean directory because the target launcher forwards its cwd to Bun. Ordinary CLI dispatch
retains the caller's working directory and project settings.

Relative home environment paths are resolved before spawning. WSL retains the Windows spelling
of `USERPROFILE` for Codex profile selection. The direct service-home entry uses the caller's
cwd for relative `sqlite_home` and its volume for Windows paths rooted without a drive.
The launcher snapshots Windows per-drive directories before spawning Bun. A drive-relative
setting uses [the caller's drive context](../codex-home.md#codex-home) even if the installed
package is on that drive. On Windows the target must acknowledge both the caller cwd and
the per-drive snapshot to skip legacy confirmation. Legacy confirmation rejects drive-relative
settings because it cannot establish the same context.
The config setting takes precedence over the environment. The probe's private acknowledgement
stays inside the Node launcher. A staged or active v1 entry without that acknowledgement
can still establish absence. For a registered home, `src/update/service-home-probe.mjs` uses
the remaining probe time to check the target's service records, manager claims and SQLite
resolver under the same isolation. It verifies the returned verdict with a final guarded
SQLite comparison when required, including for targets that ignore the cwd hook.
The verdict and any foreign subject must match the original response.
The v1 launcher response and declaration stay unchanged.

Before a possible downgrade, the running launcher checks the current registration against
legacy path requirements under the ownership lease, before tray handoff or proxy stop.
It repeats that check before replacement so a newly incompatible home can use the installed
version's recovery path. Neither check inspects the target or grants mutation authority.
npm can probe the staged target before the swap. pnpm activates the target before the
launcher can probe its files.

The Node launcher intercepts `__update-home-probe` before Desktop handoff, boot restore
and ordinary install-capable Bun resolution. It resolves Bun and its compatibility floor from the
actual probe target's package with installation disabled, then uses
`--no-env-file` with `src/update/service-home-probe-entry.ts`, which imports the authoritative
inspector rather than the CLI root/status collector. No full status fallback exists. Probes have
an eight-second timeout and 4 KiB output ceiling; errors, unsupported versions and malformed JSON
are unknown. Explicit home snapshots preserve the SQLite-home resolver and user/auth environment;
only internal launcher, service, restart-child, sibling and delegation tokens are removed.
Missing Bun in this probe returns unknown rather than exiting its caller; ordinary launcher
resolution keeps its installation and terminal failure behavior. Nested probe deadlines can refuse
a valid installation during slow cold starts; the bounds are not a readiness guarantee.
Successful updates recover a foreground runtime only when this update attempted its stop. A cold
CLI update without prior runtime state stays stopped and prints the existing manual-start guidance.

An already-running old Node parent keeps its old implementation after package replacement; these
checks cannot retrofit it. Automatic delegation requires the guarded launcher already present.
Existing stop authorization remains unchanged: stable foreign foreground recovery applies only
when that runtime's own stop/update is permitted and succeeds, not to every cross-home combination.

## The dashboard update worker

### Managed source release checks

The dashboard and `ocx system update check` use `GET /api/update/check`. For source
installs, `src/update/managed-release.ts` requires an operator-provided `OCX_MANAGED_RELEASE=1`.
The plain Node launcher in `bin/ocx.mjs` captures it in the proof-bound context before
Bun loads project dotenv. `src/cli/launcher-context.ts` requires that context for managed
release mode and removes the marker from `process.env` before dispatch.
The scheduler uses the read-only npm lookup on demand. A successful check reports
`managed_release` without a command.
A failed lookup reports `latest_unavailable` so the caller can retry. Unmarked source
checkouts retain their `git pull` guidance. The check in `src/update/job.ts` keeps every
source install ineligible for dashboard jobs.

### Worker lifecycle

`src/update/service-home-authority.ts` distinguishes matching service homes, a known foreign
registration, unknown evidence and confirmed absence. It combines service-state resolution with
the unattended native ownership inspector and the lifecycle SQLite-home comparison; physical
directory aliases remain equivalent. A changing state read is unknown. The inspector's `owned`
result alone does not establish a registration, because it also includes confirmed absence.

The dashboard worker permits service repair, manager restart and global Windows service stops
only for a matching home. Stable foreign registration and confirmed absence retain the captured
foreground runtime's existing PID/port and lease checks for direct recovery, without touching
the other registration or reporting that foreground runtime as UNSUPERVISED. Unknown evidence
refuses automatic restart. A matching home that becomes foreign or unknown after the unleased
refresh refuses both manager recovery and direct fallback. A foreign record must remain the same
observed subject for foreground recovery. Refusals persist static manual-status guidance in the
terminal error, including authority changes after installation, never recorded paths or probe output.
Package-only command displays retain the Node launcher shape with a `<path>` placeholder before
persistence; the executable and argument array retain the actual launcher path, including spaces.

Home authority is checked before initial reclaim, after releasing the repair lease, before manager
recovery, after direct-fallback lease reacquisition and at pinned-start preparation/send boundaries.
Pinned-start preparation and both ghost-listener waits share reclaim's latched authority gate.
Preparation rechecks before wrapper cleanup, each PID kill, PID/runtime-state removal and TCP-row
deletion; the waits recheck before each TCP-row deletion. A denial immediately returns the existing
restart refusal, including after a transient re-match; void-returning preparation overrides remain valid.
The manager helper checks independently after lease release, immediately before contacting the
manager, and returns distinct `refused` for foreign or unknown homes; callers cannot treat this as
an ordinary failed restart. `src/update/job-windows-restart.ts` owns scoped Windows
service stops under the same latched service guard. Pinned direct recovery receives global service-stop authority only for a matching
managed home; foreground recovery does not acquire that authority.
The preparation callback tests the current `serviceAllowed` after preparation's fresh mutation
gate: a matching registration disappearing still allows foreground PID/port cleanup, while
skipping the global wrapper stop selected before that read.

After installation, a capability refusal during restart verification leaves the dashboard job
`failed` with `restarted: false`. The worker directs the operator to inspect the serving runtime
and its owner. A refusal cannot authorize a second start. The worker retries transient capability
read failures within the arrival and stability windows. A responding listener breaks a sequence
of failed health probes, but the worker must verify it before reporting a stable restart.
If verification remains uncertain when the window ends, the worker reports an unverified restart.
A later failed health check at the arrival deadline or three consecutive health failures during
stability still permit recovery. After the stability window, npm and pnpm retry final identity
verification up to three times within two seconds, sharing that budget across health, signed
capability reads and retry delays. This applies both to the service's own restart and to an
explicit restart. Persistent uncertainty leaves the restart unverified and cannot trigger another
service install. A confirmed missing listener or a verified stale process still permits recovery.
If a direct fallback fails verification, times out or becomes unhealthy, the job retains the reason
and includes the UNSUPERVISED risk and `ocx service repair` guidance without claiming a running proxy.
The CLI replacement observer in `src/cli/update-restart.ts`
retries a missed read only for the same attested child within its original deadline.

For a matching managed home, the dashboard restart worker in `src/update/job.ts` follows the same order through
`src/update/job-supervised-restart.ts`, which sits beside it because `job.ts` is at the repository
size cap, and `src/update/job-update-tray.ts` owns the production own-foreground tray handoff for
the same reason. The helper publishes its pre-stop plan to the worker before stopping; if post-stop
status and immediate native restore both fail, the worker retains the original running state and
retries only `tray start` through its verified launcher. A failed handoff never permits package
replacement, and a failed cleanup retains the handoff error. When a service-managed install's refresh fails, is not viable, or never serves, the
worker asks the manager to restart its job before it re-acquires the lease for a direct start,
using the same helpers and the same manager-PID-against-serving-PID proof. A proven supervised
restart skips the direct start. An unsettled restart starts no competing proxy and fails the job.
The manager step releases the update lease itself once a manager is present, because the worker
reaches it without a release when it skipped the repair after a port-reclaim timeout.
Otherwise the pinned direct start runs as before, and when that proxy comes up healthy the job
still ends `failed` with `restarted: false`, an error naming UNSUPERVISED, and the warning in its
log. Installs without a service are unchanged: the direct start is their normal recovery.
Every exit after a failed manager attempt carries that outcome, including a live holder the worker
refused to replace and a listener already serving the target version, because neither proves the
manager owns the proxy.
The job store withholds multi-line text, so the worker joins the shared warnings into one line.

An armed test process (`OCX_TEST_HOME_GUARD=1`) never reaches the live manager: the default runner
refuses, matching `assertLiveServiceManagerAllowed` in the service layer.

## Coverage

`tests/update/update-mutation-boundaries.test.ts` executes production CLI and worker bodies
with injected module/process/store I/O for the import, shim, tray, PID-kill and manager-veto
boundaries, including stable controls. The runtime cases in
`tests/update/update-mutation-guard.test.ts` check the refusal latch, confirmed absence and
restricted publication. Runtime mutation guards are the security boundary for update effects
and fresh authorization.

The scanner and inventory cases are auxiliary best-effort regression lint over known patterns,
explicitly not a security boundary or a completeness proof. JavaScript acquisition forms and
transitive effects outside those patterns can escape this lint. A green scan does not establish
that all effects are guarded. `tests/helpers/update-mutation-scanner.ts` shares known patterns
with `tests/helpers/update-capability-policy.ts`; `tests/helpers/update-import-policy.ts` records
dependency/binding snapshots, and `tests/helpers/update-primitive-allowlist.ts` records exact
probe and cleanup exceptions. The orchestrated-update modules keep their rows in two sidecars,
`tests/helpers/update-review-orchestrated-entry.ts` and `tests/helpers/update-review-orchestrated-child.ts`
(shape in `tests/helpers/update-review-table.ts`), which the base tables merge unchanged; a file's
static imports may be reviewed in only one table. These snapshots confer no runtime authority.
The helper inventory scans update modules and the launcher's direct source imports using known
function/call/count patterns; detected unclassified sites fail the regression check. The launcher
resolver-body snapshot and tests/update/update-capability-policy.test.ts are likewise auxiliary.
These lint cases parse through TypeScript 7's sync client, which cannot start under Bun on POSIX
(`tests/helpers/update-lint-parser.ts`); there they are skipped, while every runtime guard case runs.
Thus the lint executes only on Windows. In the package-manager launcher it permits exit 10 after
`homePolicy` only in the exact mutation-entry refusal branch: the immediately preceding declaration
awaits `session.enterMutation()`, and the `!entered.ok` block releases the update lease and exits 10.
tests/update/update-mutation-scanner.test.ts rejects raw named-options, spread and member-read
mutants, native import aliases, Bun shell imports/references and tagged-template execution.
It also rejects direct worker/process and file-write primitives outside exact reviewed
private-artifact and read-probe exceptions. tests/update/update-effect-authority.test.ts
executes signal, TCP, service/tray and state-removal leaves with injected OS I/O.
tests/update/update-guarded-ops.test.ts exercises
getter, accessor, Proxy and function-bearing arguments at the runtime copy/gate boundary.
tests/update/update-windows-wrapper-authority.test.ts executes
the complete wrapper helper and worker restart bodies with injected external I/O for
stable, absent, unknown and foreign homes, including throwing backend and stop calls.

tests/update/update-supervised-recovery.test.ts pins the manager commands, the label and unit
against `src/service/state.ts`, the manager-PID-against-serving-PID verdict, the test guard, and
the Bun lane's ordering. tests/update/update-desktop-owner.test.ts drives the launcher lane: a
proven manager restart skips the detached start, and the fallback returns `unsupervised` for a
non-zero exit.
tests/update/update-job-supervised-restart.test.ts drives the dashboard worker: the proof
against stale and foreign records, a supervised restart skipping the direct start, an unsettled
restart failing the job, and a healthy direct fallback failing it as UNSUPERVISED.
tests/update/update-service-home.test.ts covers real two-home records, stable foreign foreground
recovery, unknown evidence, aliases, SQLite homes, state changes, post-release refusal, pinned-start
service-stop authority and matching-home recovery. Manager, probe and process side effects are injected.
tests/update/update-service-home-policy.test.ts covers schema/capability validation and transition
semantics; tests/update/update-home-launcher.test.ts and tests/update/update-home-recovery.test.ts
exercise the actual Node/Bun helper bodies with injected lease, manager, owner and spawn boundaries.
tests/update/update-recovery-authority.test.ts executes the production pinned-preparation body,
both ghost-wait call paths and CLI lease refusals with injected OS I/O, including home changes
at preparation mutation boundaries, mid-wait changes and latched transient denials.
The launcher suite also runs the complete Node update function in an isolated Node child with
replacement/control I/O intercepted; tests/update/update-bun-ownership-lease.test.ts runs the actual
Bun updater child. Both enforce the delegated baseline before replacement, retain stable-unknown
package-only success, and reject malformed baselines. The Bun child also rejects a changed
post-replacement home before shim/tray/service commands. tests/update/update-home-worker.test.ts
executes tray handoff and command injection on every platform, covering both a previously running
and a stopped tray so refusal can restore only the former, without install or refresh.
The worker suite changes absent/foreign authority under the restart lease, after the worker's last
check, and reaches the real recovery policy with no service repair or direct start permitted.
The Node child and executable Bun refusal body also cover stopped/unverified tray cleanup.
tests/update/update-tray-handoff.test.ts also drives the default Windows worker path in isolated
children with native tray I/O mocked: running, idle, absent, missing initial evidence, and post-stop
status plus native-restore failures, including a launcher cleanup failure. No handoff override is used.
