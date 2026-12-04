# 261204 Startup refused forever after PID reuse (EPERM)

Lane ocx-pid-reuse. Base `origin/dev` 981765cbae, branch `fix/start-owner-pid-reuse-eperm`. One PR into `dev`.
Issue #9230 (Windows, svchost) and a Linux report on 2026-12-04 share one root cause. Prior work on this
path: #7851 (owner recheck before journal recovery), #8045, #8552/#8562 (self-PID record and `ownerScope`),
#8697/#8920/#8987 (endpoint uncertainty, Windows bind proof), #9242 (carry of #9231: the `(Check: …)` reason).

## Incident

A Linux Remote Link child (Ubuntu 24.04, systemd user service, deb install) refused to start for about a day
after a reboot. systemd restarted it every 5-6 s (restart counter 7,434; 14,926 identical lines in
`service.log`). Codex was pointed at the dead proxy, so every model request hung with no error, while the Home
showed the link as connected.

    Proxy ownership is unverified; startup refused. PID record and recovery journal were preserved.
    Retry when the owner can be verified. (Check: pid-probe-failed)

State: `runtime-port.json` from the pre-reboot proxy naming pid 1777, and a zero-byte `ocx.pid`. After the
reboot 1777 was a thread of a root-owned daemon (`/proc/1777/status`: Tgid 1721, Uid 0; a thread id is not
listed by `readdir(/proc)`, so `ps -p 1777` shows nothing), and `kill(1777, 0)` returned EPERM. Both
loopback families refused the health probe. Restoring the same two files on 2.100.13 reproduced the refusal;
removing them let the proxy start. Any stale record naming a pid or tid that the user cannot signal reproduces
it, on any release up to 2.100.13.

## Root cause

`recoverStartJournalAfterOwnerRecheck` (src/cli/start-owner-fence.ts:7-25) refuses on any observation other
than `absent`. `observeProxyLiveness` (src/server/proxy-liveness.ts:666-695) signals each candidate pid with
`kill(pid, 0)`: ESRCH releases it, but any other error, EPERM included, sets `unknown` and **breaks before the
command-line identity check** that a signalable pid gets. Nothing in the loop can change while the foreign
process lives, and a system daemon lives until the next reboot, which recreates the same situation. So the
refusal is permanent, and the record already carried the evidence to clear it:

- `runtime-port.json` `startTime` (src/cli/index.ts:609, src/client/stop-teardown-owner.ts:75-94) is the
  owner's creation identity: `linux:<boot_id>:<starttime ticks>`, `darwin:<sec>:<usec>`, `win32:<.NET ticks>`.
- `ownerScope` (src/config/process-state.ts:46-143) holds host, boot, network and container digests, but is
  consulted only for the #8552 self-PID case.

## Findings

### Recorded PIDs trusted across lifetimes (investigation 3a)

| Record | Liveness rule | EPERM | Incarnation evidence | Consequence of reuse |
|---|---|---|---|---|
| `ocx.pid` + `runtime-port.json` (startup fence) | kill-0, then command line | unknown, before identity (proxy-liveness.ts:677-684) | `startTime`, `ownerScope` present, unused | **refusal forever** (this PR) |
| `ocx.pid` cheap read (`readAlivePid`) | kill-0 | alive (process-state.ts:419-429) | none | discovery only; identity gate follows |
| `update-orchestrated.json` | kill-0 on owner and installer pid/group (src/update/sync-update-mutex.mjs:147-206) | unknown, fences update and sync | `startedAt` (wall clock), not compared | update/sync blocked while reused pid lives |
| `service-state.json` lock (src/service/state-lock.ts:64,152) | age + kill-0 | alive | nonce per lock, not per process | lock held while reused pid lives |
| ownership mutation lease (src/service/ownership-mutation-lease.mjs:223,282) | age + kill-0 | alive | token, not process incarnation | start/service/update mutations refused while reused pid lives |
| codex shim restore lock (src/codex/shim-restore-lock.ts:114-143) | age + `isProcessAlive` | **dead** (src/lib/process-control.ts:9) | none | reuse blocks reclaim; EPERM on a live owner allows overlap |
| Codex prompt/config lock (src/codex/prompt-lock-owner.ts:91-109) | kill-0 vetoes before start-time check | alive | `processStart` present, checked after the veto | lock held while reused pid lives |
| desktop restart lock (src/codex/desktop-app/lock.ts:128-152) | kill-0 or 5 min age | dead | none | bounded by age |
| Remote Link `client-tunnel.pid` (src/client/link-tunnel.ts:251,443-478) | argv + start time for the child; kill-0 only for `ownerPid` | alive | child start time | orphan cleanup suppressed while reused `ownerPid` lives |
| Remote Link per-link pid (src/link/supervisor.ts:206,344,689) | multi-route: argv + start; one-route: argv only | alive | start time on multi-route only | one-route path can match a different process with the same argv |
| child binary fill lock, Lab ledger lock, legacy evidence lock | kill-0 + token, some age ceilings | alive | token | ledger lock held while reused pid lives; others age-bounded |
| startup journal owner (src/cli/cross-home-owner.ts:122-133) | kill-0, **no** command-line reader | may be live | none | refusal while reused pid lives, only after a loopback bind proof |

SQLite-backed locks (catalog write serialization, client lifecycle lock) are released by the OS and are not
affected.

### Startup state machine (3b)

    start -> client journal reconcile -> supervised stay-out check -> early discovery
      -> [ownership lease] -> service ownership decision -> observeProxyLiveness
           live     -> existing owner (stay out / refuse / sibling)
           unknown  -> REFUSE (endpoint-unverified | pid-probe-failed | pid-identity-unverified | probe-budget-exhausted)
           absent   -> cross-home discovery (indeterminate -> REFUSE)
                    -> loopback bind proven and journal owner pid may be live -> REFUSE
                    -> drop pid file (snapshot-guarded), reconcile journal
      -> client fence (same observation) -> publication lease -> bind -> write ocx.pid, runtime-port.json

Refusals that no later start clears without a person: `pid-probe-failed` for a pid held by another user
(Linux, macOS, Windows), `pid-identity-unverified` for a signalable pid whose command line cannot be read
(kernel threads have an empty one, `hidepid` hides it), and the journal-owner refusal for a reused pid. Endpoint
refusals clear when the listener changes.

Service managers: systemd `Restart=on-failure`, `RestartSec=5`, no `StartLimit*`
(src/service/systemd.ts:118-133), about 17,000 attempts a day; launchd `KeepAlive` on failure with the default
throttle (src/service/launchd.ts:64-87); the Windows wrapper respawns every ~5 s and the Task Scheduler restart
count never applies to that inner loop (src/service/windows-taskxml.ts:80-143). `service.log` rotates at
20 MiB with two archives (src/service/logging.ts:6,119-161), so disk use is bounded and each line carries an ISO
timestamp.

### Reported inconsistencies (3c)

| Report | Cause | Verdict |
|---|---|---|
| `ocx resolve --json` said `absent-proven` while `ocx start` refused | resolve uses `findLiveProxy` and proves only endpoints down (src/cli/resolve.ts:309-331); it never asks the PID question start asks | bug, fixed here |
| `ocx service repair`: "no proxy answered" with no reason | the health report knows only that nothing answered (src/service/health.ts:256-263); the refusal is in `service.log` | bug, fixed here (report the refusal logged during the wait) |
| `ocx status` / `ocx doctor`: "not running", generic advice | status-probes treat every kill error as dead (src/cli/status-probes.ts:116-150, src/lib/process-control.ts:9) and never run the ownership observation | bug, follow-up |
| `ocx link update` / `ocx update --plan`: installer unknown for a deb install | standalone binaries are classified only as desktop or unknown (src/update/orchestrated-entry.ts:53-57,128-145); dpkg ownership is never consulted | bug, follow-up |
| Home shows the child connected while its proxy is down | link state is the SSH forward (src/link/tunnel-state.ts:1-8,155-165); inference readiness is `unknown` (src/link/status-projection.ts:78-104) | UX bug, follow-up |

### Prior art (3d)

PostgreSQL `CreateLockFile` (src/backend/utils/init/miscinit.c) treats ESRCH **and EPERM** from `kill(pid, 0)`
as a stale lock, relying on its rule that the data directory and lock file belong to the server's own user; it
also discounts its own, parent and grandparent pids after a reboot. systemd discourages PID files in favour of
supervising the process and, on recent versions, identifies processes by pidfd inode. A pidfd pins a process only
after it is opened, so it cannot vouch for a number written in an earlier lifetime. `flock` held for the process
lifetime is the sound primitive, but every writer must participate and Windows needs its own equivalent. nginx and
redis use their pid files for signalling and do not detect reuse. The process creation time is the portable
incarnation identity: `/proc/<pid>/stat` field 22 with the boot id on Linux, `kinfo_proc.p_starttime` from the
`kern.proc.pid` sysctl on macOS (no privilege needed; `proc_pidinfo` refuses another user's process, checked on
this Mac), and `GetProcessTimes` or CIM `Win32_Process.CreationDate` on Windows. Sources are in the lane report.

## Decision: what proves a recorded pid is not our owner

The question the loop answers per candidate is narrow: is the process now at this pid number the owner the record
describes? ESRCH answers "no" today. The fix adds evidence that answers "no" just as firmly without signalling the
process, and keeps `unknown` whenever that evidence cannot be read. EPERM now leads to the identity check instead
of ending the loop; any other kill error still refuses.

1. **Creation identity differs from the record's `startTime`** (only for the pid the record names).
   Linux: a recorded boot id different from the current one means the owner ran under another kernel lifetime,
   so the local process at that number is a different process. Same boot: `/proc/<pid>/stat` start ticks
   differ. macOS: `p_starttime` from `kern.proc.pid` differs. Windows: creation time from the native handle
   read, else the CIM process table, differs by more than 1 ms. A pid names one process at a time and a creation
   time never changes, so a mismatch is proof; an equal value or an unreadable one proves nothing.
2. **Linux structure.** `/proc/<pid>/status` Tgid differs from the pid: the number is a thread of another
   process, while the owner recorded `process.pid`, a thread-group leader (a zombie leader keeps Tgid = pid).
   `/proc/<pid>/stat` flags carry `PF_KTHREAD`: a kernel thread is never an ocx process.
3. **A readable command line that is not OpenCodex** (the existing rule, now reached after EPERM too).

All three rules describe the process holding that number *here*, so they apply, and EPERM reaches them, only
when the record's `ownerScope` proves its PID was issued in the PID space this process inspects
(`sameRuntimePidSpace` in src/config/process-state.ts). On macOS and Windows that is the same host. On Linux the
scope now records the PID namespace (`ownerScope.pidNamespace`, a digest of `/proc/self/ns/pid`), which must
match, and within the same boot unless it is the initial namespace: its inode is fixed by the kernel
(PROC_PID_INIT_INO), while other namespace inodes repeat across boots and machines. Within one boot an equal
inode is either the same namespace or one that replaced a namespace already gone with all its processes.

A network namespace or container layer is not enough, which round-1 review caught: a host-network container shares
the host's network namespace but numbers its own processes, and in a Kubernetes RollingUpdate both pods are PID 1
in their own PID namespaces, so the new pod's recheck lands on itself and a different start time says nothing
about the old pod, whose listener the endpoint probe cannot see (#8552). Outside a proven PID space every
candidate keeps today's rules exactly (ESRCH, or a readable foreign command line after a successful signal);
EPERM refuses.

Consequence, and the delivered contract (round-2 review): a record written before this version cannot prove its
PID space and keeps the refusal. `ownerScope` dates from v2.100.3 and `startTime` from v2.100.6; the record in
the incident was written by 2.100.2 and carries neither, so nothing in it says which PID space or boot wrote it,
and accepting it on EPERM would reopen the cross-namespace case. Such a machine gets a refusal that names the two
files to remove, quoted by `ocx service repair` as well. Every start of a fixed version rewrites the record, so
later reboots and PID reuse recover without help. The reporting machine was repaired by hand. An owner running
on another kernel that shares this home is invisible to local evidence of any kind, ESRCH included; the
endpoint probe stays the guard there, as before.

Unchanged: ESRCH; a live ocx owner (healthz identity); a readable OpenCodex command line with an equal or
unreadable start time; unreadable identity after EPERM (still `pid-probe-failed`); every endpoint rule.

Windows (#9230): the svchost case is covered when the CIM table reports a creation time for that process, which
standard users normally receive (the command line is the field Windows withholds). This is not yet validated on
a Windows host; a host where neither read works keeps the refusal, the safe outcome.

## This PR

| Unit | Change | Proof |
|---|---|---|
| 010 | `src/server/recorded-pid-identity.ts`: the three evidence rules with injected readers; `observeProxyLiveness` uses them, and lets EPERM reach them, only for the recorded PID when `ownerScope` proves the PID space (new `ownerScope.pidNamespace`) | failing-first tests: EPERM + foreign identity released; EPERM + unreadable refused; Linux thread id and kernel thread released; earlier boot released; ESRCH and a live owner unchanged; Windows and macOS creation-time comparison |
| 020 | refusal message names the reason in words and the recovery step | message test |
| 030 | `ocx resolve` runs the same tri-state observation and reports `liveness_unknown` with its reason | resolve test |
| 040 | service start/restart/repair health report prints a startup refusal logged after the command marked the log, before the manager acted | health report test |

## Follow-ups, in priority order

1. Journal owner check (src/cli/cross-home-owner.ts:122-133): give it the same identity evidence. It refuses only
   after a loopback bind proof, so it did not fire here, but a reused pid holds it forever.
2. Ownership mutation lease, service state lock, `update-orchestrated.json`, Lab ledger lock: record a creation
   identity beside the pid and release on mismatch; treat EPERM consistently.
3. Restart storm: a distinct exit status for an ownership refusal plus systemd `RestartSteps`/`RestartMaxDelaySec`
   (ignored on systemd < 254), a launchd throttle and Windows wrapper backoff.
4. `ocx status` and `ocx doctor`: run the ownership observation when the proxy is down and name a refusal.
5. Installer detection for deb/rpm installs (dpkg ownership of the resolved binary) and owner guidance in Home.
6. Home link status: show the child's proxy readiness separately from the tunnel.
7. Codex shim restore lock and desktop restart lock: EPERM is treated as dead; Remote Link one-route pid has no
   start time.
8. Windows: validate the CIM creation-time read against a SYSTEM svchost on a real host.
