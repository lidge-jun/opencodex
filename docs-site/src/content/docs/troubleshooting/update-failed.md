---
title: Update Failed on Windows
description: What state an OpenCodex install is in after ocx update fails during the npm install step, how to finish the update safely, and which leftover folders you may delete.
---

This page is for an `ocx update` or dashboard update that stops partway, most often on Windows,
with a result like this (reported as issue
[#5624](https://github.com/lidge-jun/opencodex/issues/5624)):

```text
update command failed (1)
exit 1 · code: ENOTDIR · syscall: mkdir
```

and, afterwards, a folder next to the package that cannot be deleted because `bunx.exe` is in use
(`EPERM`).

## What state you are in

On an npm installation, the updater downloads the new version into a separate staging folder and checks
it while the proxy keeps running. It compares the download with the checksum that the registry publishes
and starts the new version once with `--version`. If any of this fails, the proxy is not stopped, and open
requests continue. Only a version that passed is swapped in, after the proxy has stopped.

If the registry's version or the installed package changes in the meantime, the updater discards the
download and prepares again, at most twice. If the change shows up only after the stop, it first starts the
installed version again.

Bun and pnpm installations stop the proxy before they install. For every installation, when a step after
the stop fails, the previous version stays installed or is put back where possible. The updater restarts the previous background
service (or the previous proxy) before it exits, when ownership and service-home checks authorize recovery.

If the terminal says that your settings from before the update were not put back, do not retry or
reinstall yet. Follow
[If an update could not put your settings back](#if-an-update-could-not-put-your-settings-back) first.

If the initial service-home check is inconclusive, for example because Bun is missing or a service
query fails, the updater can replace an idle package without stopping or restarting the proxy.
A successful package-only update prints a manual restart hint and explains that service ownership
could not be verified. Check `ocx service status` and the registered installation before restarting.
Changes in authority, unknown durable runtime ownership, Desktop supervision, a live package
runtime or an unresolved teardown receipt still block package replacement; an inconclusive check is not permission to control them.

Check that with:

```bash
ocx --version
ocx status
```

For Windows npm and pnpm installs, a dashboard update can stop before replacing the package.
If the service stop reports access denied, unreadable service or process state, unverified wrapper
ownership, or insufficient time to verify the stop, the dashboard shows that reason and its recovery
step: run `ocx stop` from an elevated terminal for access denied, end only the `wscript.exe`/`cmd.exe`
wrapper whose command line names this home's service script for unverified wrapper ownership (the
stop message gives no PID; check the command-line column in Task Manager, or
`Get-CimInstance Win32_Process` in PowerShell, before ending it), check `ocx service status` and
follow the stop message for unreadable state, or give `ocx stop` a longer `--deadline-ms` total
deadline for insufficient time. Run it in the same Windows account. Once it confirms the stop, run
`ocx update`. See [Windows service stop](/reference/cli/lifecycle/#windows-service-stop).

If the stop fails after the proxy has already stopped answering, the updater says so: the proxy is
down and Codex can still be routed to it. On a Windows service installation, when the stop
report's `settlement` certifies verified ownership, a settled service manager, certified teardown
and a dead endpoint, the updater restores the previous service once and verifies a healthy proxy
at the unchanged version; failed recovery is reported without starting a direct fallback.
Otherwise it does not start the proxy again by itself, because a service manager can still start
it on its own. Check `ocx status` first: the service may already be serving after an attempted
recovery. If the proxy remains down, run `ocx service restart` (or `ocx start` without a background
service) to serve again, or `ocx stop` to return Codex to its native setup, then check `ocx status`
and retry the update.
While the dashboard still shows that it is updating or restarting, the update is running, even if it
takes much longer than usual. The dashboard does not end it, because stopping a package install or
service repair partway would skip its recovery. Leave it running and do not start a second update. A Windows permission prompt that
nobody has answered can also hold it, so check the desktop for one.
For other failures, run `ocx update` in a terminal for details. The dashboard withholds raw
installer output because it can contain local paths.

When an npm, pnpm or Bun update needs a fresh process list for a registered Windows scheduled
task, the usual five-second allowance can grow to ten seconds if the stop deadline leaves enough
time to stop the task and verify the result. If that read finishes without a usable list, it is
read once more while a whole five-second allowance still fits. An update's stop has 75 seconds
unless `OCX_STOP_DEADLINE_MS` is set. An ordinary `ocx stop` keeps the five-second limit, a
single read and 60 seconds.

Ending the scheduled task starts PowerShell, which can be slow on a busy PC. During an update this
step can use up to ten seconds in the same way. An ordinary `ocx stop` keeps two seconds for it.

## Finish the update

### If npm staging times out

On Windows, the npm-backed `ocx update` staging install has a six-minute budget (the post-verify
`bun` rebuild has a two-minute budget, and fallback tarball downloads keep a three-minute budget).
A timeout reports `ETIMEDOUT`. On Windows, the updater terminates the installer's entire process
tree and confirms its exit before removing the stage. The proxy keeps running, because the download
comes before the stop.

If installer exit cannot be confirmed, the update fails and keeps the staging folder and
its ownership marker. Confirm that no installer or OpenCodex process runs from that folder
before removing it. A retained folder does not prevent another update attempt; a leftover update marker can, see [If every update and sync says update-in-flight](#if-every-update-and-sync-says-update-in-flight).

Check your registry connection if the install repeatedly exceeds the budget, then retry
`ocx update`. Increasing the budget is not needed to clean up a timed-out install safely.

This process-tree exit guarantee applies to Windows npm updates. POSIX retains its existing
timeout handling; complete-tree timeout cleanup remains open there.

### Retry or reinstall

Skip these steps while OpenCodex reports an unfinished restore of your settings. See
[If an update could not put your settings back](#if-an-update-could-not-put-your-settings-back).

1. Close anything that may still run OpenCodex files: the Codex app, terminals that started
   `ocx` or `bunx`, and the OpenCodex tray. A running `bun.exe` or `bunx.exe` keeps its files
   locked on Windows.
2. Run `ocx update` again from a terminal.
3. If it fails the same way, run `ocx status` and let any in-progress recovery finish. If the
   updater restarted the proxy, stop it through its owner (`ocx stop`, its service, or the desktop
   app) and confirm it has stopped. Reinstall with the same package manager that owns the install;
   for an npm install managed by the OpenCodex service:

   ```bash
   ocx stop
   npm install -g --allow-scripts=bun @bitkyc08/opencodex@latest
   ocx service restart
   ```

   Restart through the owning service or desktop app after installation completes; use `ocx start`
   when unmanaged. Replace `latest` with `preview` if you follow the preview channel.

## If ocx is missing after an interrupted update

An npm update moves the installed version aside and then moves the new one into place. If the computer stops
between these two steps, the `ocx` command is gone.

If it is safe, the background service repairs this at its next start. A service from an older version learns it with the next
`ocx service install` or `ocx service repair`. The optional native Windows service (`ocx service install --native`)
does not repair it.

In all other cases, run the command that the update printed before it replaced the package. With the default
OpenCodex home it is:

```bash
node ~/.opencodex/update/selector.mjs repair
```

In PowerShell on Windows:

```powershell
node "$HOME\.opencodex\update\selector.mjs" repair
```

If it is safe, the command puts the previous version back. If it refuses before moving anything, it leaves packages
unchanged and says why — for example because OpenCodex may still be running — and the background service stays stopped
for the same reason. A repair can also fail mid-way (for example during directory sync, verification or updating the
update record), leaving a partially completed repair where nothing *further* was changed; inspect the reported state
before trying again. If the message names an unfinished restore, continue with
[If an update could not put your settings back](#if-an-update-could-not-put-your-settings-back).

If Node reports that it cannot find `selector.mjs`, the updater was too old to install it or could not write it. If the
command says `There is no interrupted update to repair` although `ocx` is missing, it has no record of an update that it
could undo. In both cases use these steps, which need neither that file nor `ocx`:

1. Make sure that nothing runs OpenCodex any more and that no update worker or package installer is still active. Check
   for a detached `__gui-update-worker` (which can keep running after the dashboard closes), `ocx update`, or an active
   `npm`, `pnpm` or `bun` installer (on Windows, also `powershell.exe` running `npm-install-job.ps1`), and wait for any
   active updater or installer to finish before reinstalling. Step 1 of
   [the next section](#if-an-update-could-not-put-your-settings-back) shows how to stop the service and list the processes.
2. Check the `backups` folder in your OpenCodex home. If you can verify that `backups` does not exist at all (your
   OpenCodex home is readable and has no `backups` entry, not even a broken link), there is no unfinished restore and
   you may go on to step 3. If `backups` cannot be opened or read, is a broken link, or you cannot verify whether it
   exists, do not install anything yet — follow [the next section](#if-an-update-could-not-put-your-settings-back)
   instead. Otherwise, open `backups` and look at `update-snapshot-fence.json` in each `update-<id>` folder. Go on only
   if every folder is settled (or there are no `update-<id>` folders). That means the file says `"schema":1`, its
   `attemptId` is the `<id>` of the folder, and `state` is `complete`, `creating` or `incomplete`. A folder with neither
   this file nor `update-snapshot-manifest.json` is settled as well. In every other case — also if you cannot read a
   file — do not install anything yet. Follow [the next section](#if-an-update-could-not-put-your-settings-back) to
   inspect every `update-<id>` folder before installing or starting. Do not copy files out of these folders by hand.
3. Install the package again with the npm that installed it before. If you use a version manager such as nvm, switch to
   that Node version first. `npm prefix -g` shows the folder that npm installs into. In another folder the background
   service may not find the package.

   ```bash
   npm install -g --allow-scripts=bun @bitkyc08/opencodex@latest
   ```

   Replace `latest` with `preview` if you follow the preview channel. Otherwise you get an older version.

4. If you disabled the scheduled task on Windows in step 1, enable it first:

   ```bat
   schtasks /change /tn opencodex-proxy /enable
   ```

   Then start OpenCodex through its service, the desktop app or `ocx start`.

## If an update could not put your settings back

Before an npm install of OpenCodex is replaced, `ocx update` saves your settings and other state files in a
snapshot folder. If the new version fails, the updater puts those files back first and the previous
version second. If the first step fails or is interrupted, some files may be from before the update
and others from after it. The updater then starts nothing and keeps the previous version aside.

Until you settle the files, OpenCodex refuses every command that starts or restarts the proxy, and
`ocx update`. Background services, the tray and the client launchers are refused as well. The message
names the snapshot folder. `ocx status`, `ocx stop`, `ocx update --plan` and `ocx help` still work.
Reinstalling the package does not clear this state.

The snapshot folder is `backups/update-<id>` in the OpenCodex home (`%USERPROFILE%\.opencodex` on
Windows, `~/.opencodex` elsewhere, or the folder in `OPENCODEX_HOME`):

| Path in the snapshot folder | Content |
|---|---|
| `files/` | Your files from before the update |
| `live/` | The newer files that the restore had already replaced. It is missing if nothing was replaced |
| `update-snapshot-manifest.json` | The list of saved files. `"present": false` marks a file that did not exist before the update |
| `update-snapshot-receipt.json` | What the restore did. It is written after all checks and before the first change, so without it the restore changed no file |
| `update-snapshot-fence.json` | The state of the restore. If it was refused or failed, `error` names the reason |

Both folders are split by where the files belong: `opencodex-home` is the OpenCodex home, `codex-home`
is the Codex home, and `user-home` is your user folder. `roots` in the manifest gives the exact path of each one.
The files can contain API keys and other credentials, so do not share or upload them.

These steps need no working `ocx` command:

1. Stop everything that can start OpenCodex, and keep it stopped until step 6. The new version refuses to start
   while the snapshot folder is in `backups`, but the previous version may not have this check.

   **Let running work finish first.** This step ends every OpenCodex proxy of your account, also those of other
   OpenCodex homes, and interrupts their requests. From outside it is not certain which home a proxy uses, and the
   install in step 4 can replace the package that they all run from.

   **Do not stop a proxy in the usual way.** `ocx stop`, the stop command in the tray, quitting the desktop app, Ctrl+C in
   the terminal of the proxy and an ordinary `kill` can all make it change files that belong to the versions described
   below, for example those of a Remote Link connection. Do not sign out or restart the computer before step 6 either,
   because the service can start again when you sign in. If that happens anyway, repeat step 1 before you go on.

   **On Windows, disable the scheduled task now**, if you use it. Its script can put the previous version back by itself
   when files of the new version are missing, without looking at your settings:

   ```bat
   schtasks /change /tn opencodex-proxy /disable
   schtasks /end /tn opencodex-proxy
   ```

   **List the processes.** Do not judge by the port, because a proxy that hangs does not answer either. On macOS and
   Linux:

   ```bash
   ps axww -o pid,user,command | grep -Ei 'ocx|opencodex|src/cli(/index)?\.ts|__gui-update-worker' | grep -wE 'start|opencodex-desktop|__gui-update-worker|update|npm|pnpm|bun'
   ```

   On Windows, in PowerShell opened as administrator, because other terminals may not show every command line:

   ```powershell
   Get-CimInstance Win32_Process | Where-Object CommandLine -match 'ocx|opencodex|src[\\/]cli([\\/]index)?\.ts|__gui-update-worker|npm-install-job\.ps1' |
     Select-Object ProcessId, @{n='User';e={$o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner; $o.Domain + '\' + $o.User}}, CommandLine |
     Format-List
   ```

   The list also shows the user of each process. In the steps below, end only processes of the account under which you
   use OpenCodex, and one that you started for this home as another user, for example with `sudo`. Leave everything else
   alone, also a process without a user name. To end a process, use `kill -9 <pid>`, or `sudo kill -9 <pid>` if you
   started it with `sudo`. On Windows, use `taskkill /f /pid <pid>` in the same PowerShell.

   **Wait for active update workers and installers to finish.** If the list shows an active update worker — such as a
   detached `__gui-update-worker` started by the dashboard or an `ocx update` process — or a package installer (`npm`,
   `pnpm`, `bun`, or on Windows `powershell.exe` running `npm-install-job.ps1`), do not kill it. Wait for it to finish,
   then list the processes again before continuing or reinstalling.

   **End the desktop app**, if the list contains `opencodex-desktop`. It would start its proxy again. Then close the tray
   with `Exit Tray`, and close clients that you start through `ocx`, such as `ocx codex` or Codex with the OpenCodex
   shim.

   **Stop the background service.** This is safe for the files described above, because a proxy that runs as a service
   leaves them alone when it is stopped. A command for a service that you do not use reports that it does not exist. You can
   ignore that.

   | Background service | Commands |
   |---|---|
   | Windows, native service (terminal opened as administrator) | `sc.exe stop opencodex-proxy-native` |
   | macOS | `launchctl bootout gui/$(id -u)/com.opencodex.proxy` and `launchctl bootout user/$(id -u)/com.opencodex.proxy` |
   | Linux | `systemctl --user stop opencodex-proxy` |

   **List the processes again and end what is left.** On Windows, begin with every `wscript.exe` or `cmd.exe` whose
   command line contains `opencodex-service`, because these start the proxy again. Then end every proxy. A proxy is a
   process whose command line runs `ocx`, `opencodex`, `src/cli/index.ts` or `src/cli.ts` with the argument `start`.

   List the processes once more. If a proxy comes back with a new `pid`, something still starts it, so begin step 1
   again. **Do not go on to step 2 while an active update worker, an installer, or a proxy that you have to end is listed.**
2. Copy your whole OpenCodex home, which contains the `backups` folder, to a safe place. Keep this copy until OpenCodex
   runs well again.
3. Open `backups` in your OpenCodex home and inspect **every** `update-<id>` folder — not just the one named in an error
   message. **Do not copy or move any snapshot files into place by hand.** The restore merges your current keys, compares
   file formats and checks which home a file belongs to, and a copy by hand does none of that.

   Check each `update-<id>` folder against these rules:

   - **Already settled.** `update-snapshot-fence.json` says `"schema":1`, its `attemptId` is the `<id>` of the folder,
     and `state` is `complete`, `creating` or `incomplete` — or the folder holds neither `update-snapshot-fence.json` nor
     `update-snapshot-manifest.json`. Leave settled folders as they are.
   - **Unsettled, and stopped before changing any file.** `update-snapshot-fence.json` says `"schema":1`, its
     `attemptId` is the `<id>` of the folder, and `state` is `failed` or `in-progress`, **and** the folder holds neither
     `update-snapshot-receipt.json` nor a `live/` folder. The restore was refused or stopped before it changed anything,
     so your files are still the ones of the newer version. Leave your files as they are.
   - **In every other case** — if `backups` cannot be opened or read (or is a broken link), if you cannot open an
     `update-<id>` folder or read its `update-snapshot-fence.json`, if an unsettled folder holds
     `update-snapshot-receipt.json` or a `live/` folder, or if `update-snapshot-fence.json` is missing, unreadable or
     invalid — stop here. Keep everything stopped, keep all folders as they are, and
     [ask for help](https://github.com/lidge-jun/opencodex/issues/new/choose). Say which `update-<id>` folders are in
     `backups`, which files are in each unsettled folder, and what `error` in `update-snapshot-fence.json` says (if
     readable). Do not attach any of the files.

   Go on to step 4 **only when every `update-<id>` folder in `backups` falls into one of the first two cases** (either
   already settled, or unsettled with neither `update-snapshot-receipt.json` nor `live/`). If every folder is already
   settled and no unsettled folder remains, you can return to reinstalling or starting OpenCodex normally.
4. Install the newer version again with npm, because the installed package may be incomplete. To find its number, open
   `update/journal.json` in your OpenCodex home. If `snapshot` in it names your unsettled snapshot folder `update-<id>`,
   the number is `version` under `to`. Older updaters did not write that file. In that case look at
   the `.ocx-backup-<timestamp>` folders ([where they are](#leftover-folders)). Use only the one whose `.ocx-swap.json`
   names your unsettled snapshot folder `update-<id>` under `snapshot`, because another OpenCodex home can have one as
   well. The number is `installed` in that file. If nothing names your unsettled snapshot — or if multiple unsettled
   folders leave which version to install uncertain — ask for help instead of guessing:

   ```bash
   npm install -g --allow-scripts=bun @bitkyc08/opencodex@<version>
   ```

5. Only now move every unsettled `update-<id>` folder you checked in step 3 out of `backups`. This tells OpenCodex that
   the files are settled (if any unsettled `update-<id>` folder stays in `backups`, OpenCodex continues to refuse to
   start). If you move one before the install, an `ocx` command can replace an incomplete newer version with the previous
   one, which may not be able to read your files.
6. Start OpenCodex through its service, the desktop app or `ocx start`, and also the proxies of your other
   homes. If you disabled the scheduled task on Windows, enable it first:

   ```bat
   schtasks /change /tn opencodex-proxy /enable
   ```

If the newer version does not start, install a later one or ask for help. Do not install the previous version over these
files, because the restore did not confirm that it can read them.

OpenCodex keeps the snapshot of the latest successful update and the snapshot of every failed one.
You can delete the snapshot of a failed update once OpenCodex runs well again.

## Leftover folders

They sit next to the package in npm's global folder, usually
`%APPDATA%\npm\node_modules\@bitkyc08\` on Windows.

| Folder | Created by | What to do |
|---|---|---|
| `.opencodex-<random>` | npm itself, while replacing the package during a direct `npm install -g` | Delete it once no OpenCodex process runs from it |
| `.ocx-staging-<timestamp>` | the OpenCodex updater's staging install | A marked stage older than half an hour is reported but left in place; delete it by hand once `ocx start` works and no OpenCodex process runs from it. A stage without an `.ocx-update-owner.json` marker has an unverified origin — an interrupted update can leave one, but so can anything else that chose the prefix — so confirm it belongs to OpenCodex before deleting it |
| `.ocx-backup-<timestamp>` | the copy of the previous version that an older updater made | Leave it; it is removed automatically after a new version starts healthy, and restored if it does not. If your settings could not be put back, it stays until you have [settled them](#if-an-update-could-not-put-your-settings-back). At most two are kept |
| `.ocx-lkg-<version>` | the updater's copy of the last working version | Leave it. The next successful update replaces it |
| `.ocx-failed-<id>` | a new version that did not start and was rolled back | You can delete it. The next successful update removes it |
| `.ocx-removing-<id>` | an old version that is being deleted | Leave it. If it stays, the next successful update removes it |

When `ocx update` cannot start the new version, it puts the previous one back, restarts it and exits
with code 1. If it cannot show that the new version is stopped, or that it may still change the
installation, it leaves the new version in place and prints the path of the kept backup. In that case
run `ocx status` first, then retry the update or reinstall as described above. A different
version that you install by hand afterwards is never replaced by a kept backup when an `ocx` command starts.

If the computer or the updater stops in the short moment between moving the old version out and the new one
in, the shell reports that `ocx` is not found. Install the package again with the npm command above. OpenCodex keeps
that installation. If this happens during the update, your configuration is not affected. If it happens while a failed
update is being undone, your settings are already the ones from before the update.

None of the folders in this table blocks the next update by pathname. An unfinished restore in `backups/update-<id>` in the
OpenCodex home does block it, see [If an update could not put your settings back](#if-an-update-could-not-put-your-settings-back).
Every attempt stages into a new folder.
Retained staging contents still consume disk space, though, and enough leftovers can make a later
staging attempt fail with `ENOSPC`. The updater leaves leftover staging folders in place during
later updates; it reports marked stages older than half an hour after checking their recorded
ownership marker. Delete a leftover only after confirming that `ocx start` works and that no
OpenCodex process runs from it.

If a folder will not delete, a process is still running from it. Signing out or restarting Windows
releases the lock.

## If every update and sync says update-in-flight

If every `ocx update` and `ocx sync` fails with `update-in-flight`, even after waiting, restarting
the service or rebooting, an interrupted update may have left its marker behind
([#8524](https://github.com/lidge-jun/opencodex/issues/8524)). The marker is
`update-orchestrated.json` in the OpenCodex home (`%USERPROFILE%\.opencodex` on Windows,
`~/.opencodex` elsewhere).

Current releases record the Windows installer's supervisor in the marker. The marker then clears
by itself once the 15-minute fence has passed and that supervisor and the launcher are gone.
Releases up to 2.100.x did not record the supervisor. A marker they left after an interrupted
update (a closed console, Ctrl+C, Task Manager, sleep or power loss) cannot be checked, so it never
clears by itself. When that is the cause, `ocx update` and `ocx sync` in a terminal print the
marker's path and the rename command after `update-in-flight`. The dashboard, Desktop and Remote
Link only report `update-in-flight`, so run `ocx update` in a terminal to see the guidance.

On Windows, OpenCodex 2.100.17 and earlier can also refuse because of the Node.js that runs `ocx`.
Node builds that bundle libuv 1.49 or 1.50 (check with `node -p process.versions.uv`) report a
different file identity for the marker than for the open file, so even the marker of a finished
update reads as an update in flight, and no rename guidance is printed. Later releases accept that
marker. On an affected release, update Node.js to a build with libuv 1.51 or later before you retry.
Desktop and Remote Link updates need that Node.js update, because the same mismatch also stops them
after the marker check. If you cannot update Node.js yet, renaming the marker as described below
lets `ocx update` in a terminal or the dashboard update run.

Before you rename the marker, make sure no update is running:

1. No `ocx update` or dashboard update is in progress in another window.
2. No `npm`, `pnpm` or `bun` global install is running. On Windows, check Task Manager for
   `node.exe` running npm and for a `powershell.exe` whose command line contains `npm-install-job.ps1`.
3. Then rename the marker (renaming keeps a copy) and run `ocx update` again:

   ```bat
   ren "%USERPROFILE%\.opencodex\update-orchestrated.json" update-orchestrated.json.stale
   ```

   ```bash
   mv -n ~/.opencodex/update-orchestrated.json ~/.opencodex/update-orchestrated.json.stale
   ```

Use the exact path the error prints if `OPENCODEX_HOME` points somewhere else. If that path contains
characters a shell could expand or interpret, or on Windows anything other than plain ASCII, the error names the file
without a command; rename it by hand. A marker that is
still inside its fence, or whose recorded process is still running, does not print this guidance.
In that case, wait or let the running update finish.

## If the update reports an UNSUPERVISED proxy

When the background service cannot be refreshed after an update, the updater first asks launchd
(macOS) or the systemd user manager (Linux) to restart the service it already has. If that does not
bring back a proxy owned by the service, the updater starts the proxy directly so you are not left
without one, prints a warning that the proxy is running UNSUPERVISED, and exits with a non-zero
status. That proxy works, but nothing restarts it after a crash, and a later service start can
compete with it for the port. Run `ocx service repair` to hand it back to the background service,
then check `ocx status`.

Updates started from the dashboard follow the same order. If only the direct start brings the proxy
back, the dashboard reports the update as failed with the same UNSUPERVISED message even though the
new version is installed and answering; run the same repair to clear it.

On Windows, if the npm updater reports that no second proxy was started, check
`ocx service status --json`. The original port may already be serving OpenCodex or another
HTTP service, or the updater may have been unable to check it. The message distinguishes
these cases. Service supervision remains unconfirmed.

## If the proxy answers 503 after a manual install

Installing over a running proxy makes it answer `503` with `package_tree_changed` until it
restarts. Releases after 2.64.0 can restart themselves after a few seconds once the package tree
and its Bun runtime are complete. An incomplete or failed Bun postinstall prevents that recovery.
`ocx restart` or `ocx service restart` can find a proxy in that state, but restarting still requires
a complete runtime and package tree. With 2.64.0 and earlier, the
proxy stays in that state, and `ocx restart` may report that no proxy is running while the old one
still holds the port; use `ocx service restart`, or end the process whose `pid` the `/healthz`
response shows and then run `ocx start`.

If the installer has exited or failed, inspect its error and run `ocx status`. Let any in-progress
recovery finish, stop any running proxy through its owner (`ocx stop`, its service, or the desktop
app), and confirm it has stopped. Reinstall with the same package manager, allowing Bun's
postinstall to complete, then start again through the owning service or desktop app (`ocx start`
when unmanaged).

## If the update stops at the npm cache check

`ENOTDIR` on `mkdir` means npm tried to create a folder where a path component was a file, or
a link whose target no longer exists. One confirmed cause
([#6288](https://github.com/lidge-jun/opencodex/issues/6288)) is a `%LOCALAPPDATA%\npm-cache`
junction that pointed to another drive after the target folder had been deleted or the drive had
been removed.

The updater checks npm's cache folder before it stops the proxy, and the npm staging install uses
the same folder that `npm config get cache` reports. If the cache folder cannot be used, the update
stops with `cache_root_dangling_link` or `cache_root_not_directory` and leaves the proxy running:

- `cache_root_dangling_link`: the cache folder is a link or junction whose target is missing.
  Recreate the target folder, or remove the link so npm can create a normal folder.
- `cache_root_not_directory`: the cache folder, or a folder above it, is a file or sits on a drive
  that is not available. Move the file aside, or point npm at another cache with
  `npm config set cache <folder>`.

Then run `ocx update` again. If `ENOTDIR` persists after the check passes, open an issue with the
full terminal output of `ocx update` and the output of `npm config get prefix` and
`npm config get cache`.

## If a pnpm update says the path looks like a pnpm global store

pnpm 11 and 12 install global packages as a link into the pnpm store (for example
`~/Library/pnpm/store/v11/links/...` on macOS or `~/.local/share/pnpm/store/v11/links/...`
on Linux). The updater accepts such an install only when pnpm itself names the store it uses: it runs
`pnpm store path` for your pnpm home and checks that the installed package lies inside that store.
A store-like path, marker files or `.modules.yaml` are never enough on their own.

If that check cannot be made when the updater first identifies your install, the update stops before
it installs or removes anything (pnpm's store query itself may create an empty store folder). The
message includes `this install's path looks like a pnpm global store`
and then the command to run instead. The updater repeats the store check after `pnpm add`; if pnpm's
store answer no longer passes at that point, the update stops without a rollback, because the updater
can no longer confirm which store a rollback would write to. Check `ocx --version`, then use the
pnpm command below.

Common causes:

- pnpm is older or newer than the versions whose store behavior was checked (11 and 12). Run
  `pnpm --version`.
- `PNPM_HOME`, or a folder above it, is a symbolic link, or pnpm prints a store path that is
  not a single absolute `v<N>` folder.
- On Windows, the pnpm home, the global folders or the store path contain one of `"%!^&|<>`, which
  cmd.exe cannot pass to pnpm safely.
- The global group sits under a folder whose name merely looks like a store (a `v<N>/links`
  folder, or pnpm's `files` and `index` markers) without being the store pnpm reports.

In each case, update with pnpm itself and then restart the proxy:

```bash
pnpm add -g @bitkyc08/opencodex@latest
```

A default pnpm 11 or 12 setup passes this check and updates normally with `ocx update`.

## Desktop app update stalls or fails on "Installing update…"

In the OpenCodex desktop app, **Install update** downloads the installer from GitHub
Releases and verifies its signature. The update window reports whether verification failed,
the runtime could not stop or be identified, another stop is in progress, or the platform
installer failed. If the window times out, check the update status before retrying.

If the package download fails, the window links to the offered version when it is known.
Use that link, or find the same version on
the [OpenCodex releases page](https://github.com/lidge-jun/opencodex/releases), and download
the installer for your operating system and architecture. Preview versions have their own
release pages; choose the version the app offered.

Before running the installer, stop the proxy through its owner and confirm it has stopped:

1. Quit the OpenCodex desktop app from its tray menu to stop an app-owned proxy.
2. If a service owns the proxy, stop it through the service's controls (`ocx stop` for an
   OpenCodex-managed service). For an unmanaged terminal proxy, stop it in that terminal.
3. On Windows, use this process listing to help identify any remaining runtime:

   ```powershell
   Get-Process -Name ocx, opencodex-desktop, bun, bunx -ErrorAction SilentlyContinue
   ```

   The listing does not establish which app owns a process. Identify the OpenCodex runtime
   and stop it through its owning app or service; a `bun` process may belong to another app.
   Wait for the owning app and proxy to exit before installing.

Run the downloaded installer, then reopen the desktop app or restart the owning service.

On Windows, `& "C:\Program Files\OpenCodex\ocx.exe" update --desktop` (from an elevated
PowerShell terminal signed in as the account that runs OpenCodex, adjusting the folder to your installation) performs the same verified download and a
silent install without the app window, then restarts the proxy into the new version. If you
already ran an MSI by hand and `ocx status` warns that the installed version is newer than the
running proxy, the same command restarts that old proxy without reinstalling.

On macOS, `/Applications/OpenCodex.app/Contents/MacOS/ocx update --desktop` does the same by
swapping the app bundle; on Linux, `/usr/bin/ocx update --desktop` installs the Debian package as
root or through non-interactive `sudo` and restarts the proxy (a managed background service is
restarted by systemd on the new version). If it exits
3 with `recovery-required`, an earlier macOS update was interrupted in a way it could not finish or
undo on its own: the message names the hidden `.ocx-desktop-update-*` folder beside the app, which
holds the other bundle. Exit 77 means the account cannot install (no write access to the app on
macOS, or no root or `sudo -n` on Linux).

## Windows permissions and PATH

For npm, bun and Desktop MSI installations, the update refuses before replacing files if the installation directory is not writable. For a pnpm global installation, the update does not check write access first, so a write error comes from pnpm itself. Use an account with the required access; for an MSI installation, run `& "C:\Program Files\OpenCodex\ocx.exe" update --desktop` from an elevated PowerShell terminal, adjusting the folder to your installation. A bare `ocx` can resolve to a package installation, which cannot update the desktop app. For a Desktop MSI update, exit code 77 means elevation is required, and any other failed write check exits 1 with its own message before the download starts. If a PATH warning names another `ocx`, check the order of your PATH entries and use the intended installation.

When scheduler repair re-registers an existing task, it suppresses UAC when `OCX_UPDATE_NO_UAC=1`, `CI` has a non-empty value, or an SSH session is detected. Recovery is the exception: if a failed replacement left the task missing and Windows denies recreating it, repair can still show a UAC prompt to restore the previous task. If service refresh fails in one of these sessions, run `ocx service repair` from a terminal opened as administrator.
