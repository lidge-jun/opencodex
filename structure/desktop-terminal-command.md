# Desktop-owned terminal command

How OpenCodex Desktop puts its bundled `ocx` first on the user's PATH, how it records what it owns, and
what it refuses to touch. The shell surrounding this feature (startup sequence, tray, update page) is
described in [Desktop shell](desktop-shell.md); design history is in
`devlog/_fin/261009_desktop_owned_path_cli/`.

`desktop/src-tauri/src/cli_command.rs` schedules one blocking reconcile after launch-origin
adoption, independently of proxy startup. Stable macOS apps, Windows installs and Linux deb
installs configure the command by default; off survives launch and removal. AppImage,
temporary, translocated, debug and unpackaged launches do not install it.

`desktop/src-tauri/src/cli_command_record.rs` owns the private `.opencodex-desktop/cli.json`
record (64 KiB cap), OS-backed lock and external pending journals with before/after digests.
The record grants generated-file ownership only, never runtime, service or shutdown authority.
Lock acquisition is nonblocking and excludes a second open in the same process. An owning guard
explicitly unlocks before closing, including on failed opens: Unix releases the shared file
description with `LOCK_UN`; Windows releases offset 0, length 1 with `UnlockFileEx`.
An enabled record carries a validated host-platform bundle even on its first pending save;
disabled intent wins over pending work. Invalid records and journal conflicts block mutation;
unreferenced journals are deleted only under the lock after a valid (or absent) record read.
On macOS and Linux every private path must be user-owned without extended ACLs, otherwise nothing is written.
On Windows `desktop/src-tauri/src/cli_command_windows/private_acl.rs` accepts the user or Administrators as owner
(an elevated launch creates files owned by Administrators) and entries for the user, SYSTEM and Administrators.
The root must have a protected DACL. It may also hold read-only entries of other accounts, such as the one the
Codex sandbox adds to profile folders, because everything Desktop creates in it gets a protected DACL of its own
and a new data file is opened without sharing until then.
Any other owner, write access or deny entry refuses with `private-acl-unsafe`, the account and the `icacls`
command that clears it.
Atomic replacement flushes and closes its write handle before publishing the new file by rename,
so the published executable is never held open for writing by the replacing thread.
`desktop/src-tauri/src/process_spawn.rs` owns a production process-wide Unix gate.
Executable atomic writes take it exclusively before opening the temporary file and release it after
closing and publishing; ordinary record and rc writes do not take it. Process creation takes a
guard through exec, so no child inherits the writable executable descriptor. Closing only the parent's
close-on-exec descriptor would leave a forked duplicate writable until that child's exec.
On Apple systems creations also exclude each other. Without `pipe2`, std and `os_pipe` open a pipe and
set `FD_CLOEXEC` afterwards; a process created in between, such as the long-lived runtime, would keep
the pipe open and its reader would see no EOF. Linux opens pipes atomically and keeps creations shared.
The creation guard (`with_spawn`) covers runtime start (`sidecar.rs`), resolve, claim and stop output
futures and macOS launchctl/plutil probes (`login_registration.rs`). It never covers a wait for the child.
Shell-plugin output futures go through `with_spawn_by`, which takes it for the first poll only. That
poll must start the child synchronously; later polls read the result and never wait at the gate. While
the gate is busy the first poll stays pending instead of blocking the async worker, and the caller's
deadline covers that wait: nothing is created once it has passed.
Browser and Login Items launchers, updater install helpers and app restart use `with_launcher`. These
library calls also wait, for their child or for the main thread, so they exclude executable writes only.
Their children are outside the pipe exclusion: `/usr/bin/open` can briefly hold a probe's pipe, and an app
restart that falls back to starting the binary directly can keep a stray descriptor.
The configured LaunchAgent registration and Linux autostart write files without spawning commands.
Windows uses the same call sites without a lock. Rust fixture writers and spawners use this production
mechanism too; tests cover exclusion in both directions, pipe inheritance, writer order, spawn errors and
async Pending release.
A queued writer goes before later creations, so a stream of them cannot starve it; it still waits for
running creations and other writers. While a launcher is active creations pass the queue, avoiding
deadlock when a plugin waits for a main-thread callback that creates another process.

`desktop/src-tauri/src/cli_command_posix.rs` generates a fail-closed shim, shared PATH helper
and final managed zsh/bash/fish blocks. Reconcile separates desired rc targets from recorded
ownership; remove walks the recorded list and preserves modified blocks and unsafe files.
An rc file with an ACL is never rewritten (`rc-acl-present`). The shim captures exported
Anthropic slot names with an argv-bound random proof before dotenv; failure keeps stripping.
Persistent bundle registration rejects raw and canonical locations under system and OS temporary
directories. A caller-selected TMPDIR counts only when it resolves inside a recognized temporary
root or a shared sticky directory, so ordinary `/Applications` and user Applications bundles
remain eligible even beneath a custom temporary-directory override.

`desktop/src-tauri/src/cli_command_windows.rs` preserves raw HKCU Path text/type, changes only
the owned entry and broadcasts Environment; a top-level `notifyPending` debt survives crashes and
removal until a broadcast succeeds. Machine-Path conflicts are partial; open shells unobserved.

The tray and desktop-only dashboard entry beside Desktop update open `desktop/ui/cli.html`;
`desktop/ui/cli.js` renders only the newest status or action response and never sends a path.
`gui/src/lib/desktop-shell.ts` selects the platform's exact app origin. Four path-free commands
are guarded by the main window's local CLI page; Back uses `return_to_dashboard`, guarded for
the update and CLI pages, falling back to the startup page when no dashboard is ready. Removal
saves off first. Configuration cannot enforce selection against aliases or later PATH edits.

For eligible POSIX npm/pnpm calls, `src/lib/desktop-cli-handoff.mjs` keeps a settled,
enabled Desktop selection even when the target disappears: validation fails with
`target-unusable`, and a synchronous or asynchronous spawn failure returns `spawn-failed`.
Neither failure resumes package/Bun execution. Repair the Desktop command, disable it,
or explicitly use `OCX_NO_DESKTOP_HANDOFF=1` for a package invocation. Missing/disabled
records, maintenance exclusions and Windows PATH selection retain their existing behavior.
The launcher's SIGINT/SIGTERM/SIGHUP forwarders (`src/lib/launcher-signal-forwarding.mjs`) are
installed before the Desktop target or the Bun child is spawned. A signal that arrives once the
child has started, even before `spawn()` returns, therefore reaches that child; it cannot kill the
launcher by default action and orphan the child while the sync mutex stays held.
tests/cli/ocx-launcher-desktop-handoff.test.ts exercises refusal and restored-target handoff.
