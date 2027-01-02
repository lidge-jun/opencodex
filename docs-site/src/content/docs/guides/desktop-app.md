---
title: Desktop App
description: Install and use the OpenCodex desktop app on macOS, Windows, and Linux.
---

The OpenCodex desktop app combines a native tray with the web dashboard. Its bundled CLI
resolves an existing local proxy; the app starts its bundled runtime only when absence is proven.

The dashboard is served from the resolved local proxy endpoint (port `10100` by default).
The desktop app is a local shell around that dashboard and its bundled runtime.

## Install

### macOS

Download `OpenCodex-<version>-macos.dmg` from the
[latest release](https://github.com/lidge-jun/opencodex/releases). Open the DMG and drag
`OpenCodex.app` to Applications. The app requires macOS 13 or later.

Release builds of `OpenCodex.app` are signed with a Developer ID and notarized by Apple, so on
first launch macOS normally asks only for the standard confirmation for a downloaded app. If macOS
still blocks it, use **System Settings → Privacy & Security → Open Anyway**.

#### Homebrew (desktop app)

Alternatively, install the desktop app using Homebrew Cask:

```bash
brew install --cask opencodex
```

- **In-app updates (`auto_updates`)**: The desktop app has a built-in updater, and the Cask declares `auto_updates true`. A named `brew upgrade --cask opencodex` or a greedy upgrade can still replace an app updated to a newer version in-app. Check the installed app and Cask versions before upgrading with Homebrew.
- **CLI and background service**: The Cask installs only `OpenCodex.app`, which bundles its own CLI and proxy runtime. You can install a separate `ocx` via npm or release archives for a standalone CLI or headless service; both share `~/.opencodex`. To give that CLI the service, quit OpenCodex, select the separate CLI explicitly (including bypassing [Desktop’s package-launcher handoff](/getting-started/installation/) if enabled), and run `ocx service install`. See [terminal command selection](/guides/desktop-app/#using-the-ocx-cli-with-the-desktop-app) and [runtime ownership](/reference/cli/lifecycle/#runtime-ownership).
- **Service after a Cask upgrade**: The Cask's uninstall step can remove the `com.opencodex.proxy` launchd job and plist, even when they belong to the separate CLI, stopping its background service. After upgrading, quit OpenCodex and, in a macOS GUI login session, use that explicitly selected separate CLI to run `ocx service status`. If the service is absent, run `ocx service install`; if it is installed but not loaded, run `ocx service repair`. Check `ocx service status` again. `ocx service install` takes the port from `OCX_BAKE_PORT` or `config.port`, not from the removed job, so if either changed since the service was registered, update clients that still point at the old port. The same uninstall step removes Desktop's own Start at Login item (the `OpenCodex` launchd job); turn **Start at Login** back on in OpenCodex if you use it.
- **Data removal with `--zap`**: `brew uninstall --zap --cask opencodex` removes `~/.opencodex` and `~/.opencodex-desktop`. This deletes shared CLI and Desktop configuration and state in those directories. Back up any data you want to keep before using `--zap`. Cask definitions before 2.97.0 did not list these two directories, and Homebrew may uninstall with the definition recorded at install time, so check whether they remain after `--zap` and remove them yourself if you want them gone.

### Windows

Download `OpenCodex-<version>-windows-x64.msi` and run the installer. Code signing through
SignPath Foundation is rolling out ([Windows Code Signing](/reference/code-signing/)). Until a
release carries the signature, Windows SmartScreen may warn about an unsigned installer; choose
**More info → Run anyway** after confirming that you downloaded it from the release page.

One installer page describes the anonymous daily usage summary OpenCodex sends, links the
[privacy statement](/reference/code-signing/#privacy), and has a **Send anonymous usage
statistics** checkbox, checked by default. Clear it and the app saves the opt-out to your
opencodex config the first time it starts, before any proxy runs. The choice applies to every
account on the computer, once for each account, so it also works for a silent install run by an
administrator or a deployment tool (Intune, SCCM). For a silent install, pass
`OCX_TELEMETRY_CHOICE=optout`:

```powershell
msiexec /i OpenCodex-<version>-windows-x64.msi /qn OCX_TELEMETRY_CHOICE=optout
```

The installer needs administrator rights and records the choice for the whole computer.
Only `send` keeps telemetry on; `optout`, in any letter case, and any other value (`off`, `0`) turn it off.
Each install that passes `OCX_TELEMETRY_CHOICE` records a new decision, so a deployment that reuses
the same command for every version applies the opt-out again after each upgrade, over any dashboard
choice made since.

Leaving the box checked does not start sending by itself: the dashboard still shows its one-time
notice first, and a checked box never turns telemetry back on for an account that turned it off.
In-app updates, reduced-UI installs (`/qr`) and maintenance runs of the installed version skip this
page and keep the recorded choice. Running a newer installer by hand shows the page again, unchecked
if you opted out before. Continuing without changing the box keeps that earlier decision as it was,
so it is not applied again over a choice you made in the dashboard since; changing the box records a
new decision.

If you installed the background service with `ocx service install`, it can start a proxy at logon
without the app. An opt-out recorded by a later installer reaches that service's config the next
time the app starts; until then the service may still send its daily summary. To stop it at once,
run `ocx telemetry disable`.

### Linux

Download `OpenCodex-<version>-linux-x86_64.AppImage` or
`OpenCodex-<version>-linux-amd64.deb` from the release page.

For the AppImage:

```bash
chmod +x OpenCodex-<version>-linux-x86_64.AppImage
./OpenCodex-<version>-linux-x86_64.AppImage
```

For Debian-based distributions:

```bash
sudo apt install ./OpenCodex-<version>-linux-amd64.deb
```

The tray icon requires an AppIndicator-capable desktop environment.

## First launch

The app asks its bundled CLI to run `ocx resolve --json` and attaches to a reachable local
proxy if one is already running. It starts the bundled runtime only when the CLI proves
absence; an uncertain result is shown as a startup failure. The dashboard then opens in
the app's webview at the resolved loopback endpoint. A login launch that starts hidden in the
tray keeps the lightweight startup page instead, and loads the dashboard the first time you open
it from the tray or launch the app again.

Use the tray's **Open dashboard** or **Open in browser** action to move between the
embedded dashboard and your normal browser. The tray also provides update checks.

On Windows, approving **Take over** allows up to 90 seconds of startup work for the existing
runtime to stop safely, ownership to transfer, and the bundled runtime to start. Time spent
deciding at the prompt does not count toward this limit. Keep the app open while it finishes;
if it fails, use **Retry** to resolve the current runtime again.

On macOS, closing the dashboard keeps the app running in the menu bar. Use **Open Dashboard** from the menu bar or reopen OpenCodex from Finder to restore the dashboard without restarting the proxy. The Dock icon appears while the dashboard is open by default. Enable [**Hide Dock icon**](/guides/macos-menu-bar/#menu-bar-and-usage-panel) from the menu bar to keep it hidden.

On Windows, **Start at Login** quotes the executable path in the current-user startup
registration, including installations under `Program Files`. Previously enabled
registrations are updated once on launch. Startup entries you disabled in the tray
or Task Manager remain disabled.

## Using the ocx CLI with the desktop app

On a stable macOS app, Windows installation, or installed Linux deb, Desktop automatically
configures its bundled `ocx` for new terminals at launch. Open **Terminal command** beside
**Desktop update** in the dashboard sidebar, or **Terminal command…** in the tray menu,
to turn it off, repair it, or remove it. Turning off **Use Desktop's ocx command in new
terminals** removes the managed configuration; **Remove terminal command** also keeps
the off choice for future launches. AppImage and development launches do not configure it.

macOS and Linux use a shim in `~/.opencodex-desktop/bin`, a shared `path.sh` helper and
managed blocks in zsh, bash and fish startup files. Desktop records ownership and recovery
information in `~/.opencodex-desktop/cli.json`; deleting that record does not remove the
command or its shell blocks. The Linux deb's `/usr/bin/ocx` remains unchanged. Windows
prepends the installation directory to the user `Path`, preserving its other entries.
A command in the Windows system `Path` can still take precedence; Desktop reports that
conflict as partial configuration and does not change the system `Path`.

If the page reports `private-acl-unsafe` on Windows, the permissions or the owner of
`~/.opencodex-desktop` or a file in it are not safe. When the message names an account and
an `icacls` command, run that command, then choose **Repair**.

After enabling or repairing, open a new terminal. Check `type -a ocx` on macOS/Linux,
or `Get-Command ocx -All` and `where.exe ocx` on Windows. Existing shells, aliases,
absolute commands and later PATH changes can still select another executable.
Configuration persists after Desktop quits. If the bundle is missing, the POSIX shim
fails with repair/removal guidance instead of silently selecting another `ocx`.

On POSIX, the shim preserves shell-exported Anthropic settings when launch-proof tools
are available. If proof generation fails, and for Windows direct execution, the bundled
CLI retains its existing stripping of untrusted Anthropic environment settings.

On macOS, Linux and Windows, `ocx status` and `ocx doctor` identify OpenCodex Desktop
when they verify that the app runs its bundled proxy, even without recorded ownership.
`ocx status` shows `Runtime supervisor: OpenCodex Desktop`; neither command recommends
CLI service repairs for that runtime. On macOS and Linux, turn on **Start at Login**
in the OpenCodex menu instead of installing a background service. Startup safety credits the app only when its login registration is verified;
if it cannot be verified, follow the Desktop guidance in status.
Inside the app, the dashboard's Getting started checklist lists adding a provider and
sending a first request, with no Start at Login step: installing the app and opening it the
first time turns Start at Login on. In a browser dashboard for a proxy the app runs, the
checklist's last step is
**Turn on Start at Login** and opens the Desktop card on the Startup page. It is marked
done only when Startup safety verifies the registration and the app runs the proxy. It
shows as to do when Start at Login is verified off, or on macOS when the app is confirmed
not to be running the proxy. Otherwise the step stays unmarked, which is the usual case on
Windows (the registration is not verified) and on Linux without a verified autostart
entry; check the item in the OpenCodex menu yourself.
To put the checklist away, choose **Hide** on Home's Getting started card; **Show on Home**
on the **Checklist** tab under **Route** brings it back. The choice is remembered per
browser profile, and the app's window keeps its own.
The Startup page shows a quiet **Start at Login not verified** note when the app's
registration cannot be checked. A verified disabled registration is shown as action required.
On macOS the menu's **Start at Login** item is checked only when Startup safety would
verify the same registration. Otherwise the item is unchecked and its label says why:
**disabled by macOS** opens System Settings → General → Login Items & Extensions, where
you allow OpenCodex to open at login; **another OpenCodex copy** means the login item
belongs to a different copy of the app, so turn it off from that copy; **registered app
is missing** means the login item names an app that no longer exists, so delete
`~/Library/LaunchAgents/OpenCodex.plist` and turn the item on again; **status unknown**
means the registration could not be read. While the app runs the proxy, the Startup page keeps the
background service installer disabled; to use it instead, quit OpenCodex and run
`ocx service install` in a terminal. The Codex launcher shim can still be installed there.
When a Codex launch finds no proxy, the bundled CLI waits for independently verified Desktop
recovery, including when Desktop has no recorded ownership claim. A matching Desktop that has
stopped its proxy, or whose recovery cannot be verified, produces an error — except that on a
platform without live-image verification a recorded ownership claim with the app still running
keeps the existing bounded wait. A process name or
locator file alone does not block ordinary CLI startup. The shim opens OpenCodex on macOS if it
quit and its recorded ownership matches a valid **Start at Login** registration. Automatic
reopening selects that registration's app bundle path and checks that its declared main
executable matches the registered Desktop executable. If registration is missing, stale or
inconsistent, open OpenCodex manually; another copy with the same bundle identifier is not
selected as a fallback. If the shim reads "activation not confirmed", add
`. ~/.opencodex/codex-shell-env.sh` to your shell startup file after other PATH setup.

Recovery verification covers the matching bundled CLI on macOS/Linux and the protected system
Debian installation. An old npm-created shim can pin a separate Bun/CLI installation and bypass
Desktop's terminal-command handoff. That entrypoint cannot verify a macOS or Windows Desktop,
including an official signed copy, or an arbitrary per-user Linux copy. Recreate the shim from
Desktop's Startup page or invoke its bundled CLI. Windows cannot yet establish the live image
identity required for this recovery proof; an identified running sibling earns no recovery credit
and, without a recorded Desktop claim, reports an error instead of starting a CLI proxy — even
when its on-disk signatures are valid. With a recorded claim and the app running, the CLI keeps
its existing bounded wait for Desktop's proxy.

The bundled CLI is `/Applications/OpenCodex.app/Contents/MacOS/ocx` on macOS and
`/usr/bin/ocx` for the Linux deb package. Run that executable with `status` to check
the app's proxy. Windows verifies live supervision when the proxy child is already running, but **Start at Login** remains
unverified there and Desktop receives no startup protection credit.

While the CLI detects Desktop supervising the proxy, `ocx service install`, `repair`,
`start`, and `restart` refuse before changing the service, even without recorded ownership
or verified login registration. Quit OpenCodex, then run `ocx service install` to move
startup management to the CLI. A duplicate `ocx start` names the Desktop supervisor.

Use **Check for Updates…** in the tray to update the app's bundle. The bundled compiled CLI reports `installer: "standalone"` and `reason: "standalone_install"` from `ocx system update check`, with `canUpdate: false` and guidance to use Desktop updates. `ocx update` refuses
package replacement while Desktop supervises the proxy, even for a separate npm/Bun install;
quit OpenCodex first to update that install. An accepted `ocx restart` reports that Desktop
starts the replacement and waits for it to become healthy. A newer PATH CLI cannot use
`ocx restart` to replace the app's proxy with its own runtime.

Terminal `ocx stop` still stops the proxy, but Desktop may start it again after a short
backoff. Use **Stop proxy** or **Quit** in the tray to keep it stopped. Ordinary stop prints
this reminder on stderr; `ocx stop --json` skips the supervision probe and reminder.

These guards are early warnings in current CLIs and runtimes; older versions can lack them.
A probe that saw Desktop but could not finish verification also blocks the operation. Once blocked, a later inconclusive probe
does not clear it; a check must positively show no Desktop supervision. With no prior
Desktop evidence, an inconclusive or unsupported probe keeps the existing command behavior.
Recorded-ownership guards still apply independently.

## Startup safety on macOS and Linux

Startup safety reports **Desktop app** protection when fresh diagnostics verify
live supervision of the bundled proxy and that same app's **Start at Login** registration.
Recorded desktop ownership is preserved separately; supervision does not create a claim.
On Linux, the pinned autostart backend writes the login entry to
`~/.config/autostart/OpenCodex.desktop`, even when `$XDG_CONFIG_HOME` is set. Startup
safety reads that entry and the desktop install-id under `~/.config`. When
`$XDG_CONFIG_HOME` points elsewhere, the login session searches a different autostart
directory, so startup safety does not credit the entry as restart protection.
The entry counts only while it is not marked `Hidden=true` or
`X-GNOME-Autostart-enabled=false`, and has no `OnlyShowIn`, `NotShowIn`, or `TryExec`
condition. Its `Exec` must be an unquoted absolute path to `opencodex-desktop`, without
spaces, escapes, or field codes, followed by exactly `--autostart`. The resolved
executable must still be named `opencodex-desktop`, with its bundled `ocx` beside it.
Startup safety reads the full evidence chain twice and grants protection only when
both reads agree.

AppImage installations do not receive verified Desktop protection: the autostart backend registers the outer
AppImage path, while the live desktop process runs inside its mount. Startup safety
cannot verify that relationship and does not credit AppImage protection.
A missing or stale check does not earn restart-protection credit. If Desktop owns or
supervises the proxy, the page shows an informational note and asks you to check
**Start at Login** in the OpenCodex menu. Service installation or repair stays disabled
while that ownership remains. The launcher shim can still be installed when diagnostics are fresh;
its Install button is disabled while diagnostics are stale. On Linux without a tray, inspect
`~/.config/autostart/OpenCodex.desktop` and the conditions described above. The command
`ocx restore` is still available to undo Codex routing.

Normal desktop updates replace the bundled CLI with the fixed startup probe. No local
patch needs to be preserved across an update.

## Zoom

On macOS and Linux, Cmd (macOS) or Ctrl (Linux) with `+`, `-` and `0`, or Ctrl with the mouse wheel,
zooms the window between 50% and 300% in 10% steps, and `0` returns to 100%. The sidebar shows the
same level next to the theme switch, as `-`, the current percentage and `+`; clicking the
percentage returns to 100%. The level is
remembered and applied again the next time the app starts. The dashboard comes from the proxy the
app is attached to, so an app attached to an older proxy keeps the earlier behaviour (20% steps, not
remembered, no sidebar control) until that proxy is updated. Windows uses the browser engine's own
zoom, which is not remembered.

## Keeping the proxy running

The app keeps the proxy it started running. When that proxy restarts itself — after
**Connect as Child**, a memory restart from the dashboard, or disconnecting a Child — the app
starts the new proxy on the same port, usually within about a second (a few seconds when the proxy
already restarted in the last two minutes), and reloads the open dashboard, so the
tray's Stop still reaches it and Quit still ends it. If the proxy exits without being asked (a
crash, or `ocx stop` from a terminal), the app starts it again after a short delay that grows from
3 to 30 seconds while the proxy keeps failing. If the proxy stops answering on its port, the app
notices within about 15 seconds and recovers the same way; for a proxy it did not start (a
background service, or one you started yourself), it first waits about a minute for that proxy to
come back. While recovering, it never stops or replaces a proxy that something else already runs on
that port; it attaches to that one instead, without asking to take it over. That includes a Child's
proxy that a background service restarted after **Connect as Child**: the app attaches to it and
shows the Child's dashboard. If the port is held by something the app cannot use, such as a proxy
bound to an address other than `127.0.0.1`, the app stops retrying and waits for that to change. A
recovery that finishes while the update page is open leaves that page on screen.

The tray's **Stop proxy** and **Quit** keep the proxy stopped. The dashboard's own stop (pulling the
proxy lever at the foot of the sidebar all the way down) does not stop a proxy the app runs,
because the app would start it again: it says so and changes nothing. What the app decided and why is
recorded in `runtime-supervisor.log` in the app's log directory (`~/Library/Logs/com.opencodex.desktop`
on macOS).

## Usage in the tray

On macOS and Windows, click the tray icon to open a compact usage window. The tray's
**Show usage** action also opens it, including on Linux desktops whose tray does not
forward click events. On Linux the dashboard opens at startup, including when the
desktop environment does not expose a tray icon.

The usage window shows Today and 30-day totals, the configured usage chart, a compact
model list, and provider/account limits. Quota reset countdowns sit beside their bars;
hover for the exact reset time. Existing **Menu bar & widget** settings control the
visible sections and chart. Hidden providers are excluded from the title, totals, quotas and chart.
The chart includes activity from the current time interval. A partial-data indicator means some
chart data cannot be attributed reliably. Missing measurements are not presented as zero usage.
On Windows and Linux, scroll within the usage window to reach Refresh and Dashboard at the
end of a long account list.

On macOS, this window uses native SwiftUI controls and a scrollable AppKit panel. Apple
Liquid Glass is used on macOS 26 and later; older systems use the native popover material.
The header and the Refresh and Dashboard buttons remain visible while scrolling long
account lists. You can also open it with **View → Show Usage** (Command-Shift-U).
Press Escape or click outside the panel to dismiss it.

The tray menu shows today's request count and tokens, with estimated cost when enabled.
It uses the same local-day usage as the widget. Choose **Refresh now** to update immediately;
the app also refreshes every 60 seconds. Display preferences remain in the dashboard's
**Menu bar & widget** section. Turning off **Today** hides the summary, and turning off
**Cost** removes the cost from it.

Unavailable or explicitly unmeasured usage is shown as `—`, not as a measured zero.
Choosing the icon-only headline clears the previous counter. Abbreviations preserve
whole-number zeros: ten million tokens is `10M`, not `1M`.

## Updates

Choose **Check for Updates…** in the tray menu to check immediately. Release builds also
check automatically after startup and every six hours.

### Preview updates

By default the app installs stable releases only. To try upcoming versions, turn on **Get preview updates** in the tray
menu. The app then offers the newest signed preview, and also every newer stable release. Previews are less tested than stable releases.

Turn the item off to go back. The app withdraws a preview it has not installed yet. If a preview is already installed, it
stays until a newer stable release is published, and the app then updates to that. You cannot change the setting while an
update is installing.

Version 2.100.38 and earlier do not have this setting. Update to a newer stable release first.

### Install an update

When the Tauri updater finds a newer app version, a blue dot appears on the macOS menu-bar icon or the Windows/Linux tray icon where a tray host is available. The embedded dashboard shows the same desktop update signal. A normal browser connected to the same proxy still shows the proxy package update state. If the shell stops reporting for about three minutes, the embedded badge becomes unknown until it reconnects. The dot reports availability; installation remains an explicit action.

In the desktop app, choose the dashboard's update button to open the app's update page.
There you can check again, install a pending signed update, or return to the dashboard.
You can also install from the tray menu. If installation fails, reopen the menu.
**Retry update** shows the version and the reason the attempt stopped. Checking again
keeps the reason visible while the same update is available.
If the runtime does not stop, the tray and update page show one fixed reason instead of raw
diagnostics. Recognized reasons are: Windows denied stopping the service (run `ocx stop` from an
elevated terminal), the safe stop budget was too small (retry `ocx stop` from a terminal), a
service wrapper started outside the service, unreadable service state, or another program holding
the runtime's port. Any other failure reports “the runtime did not stop” instead of raw details.
Unfinished Codex history cleanup, for example while Codex is open, does not block the install once
the runtime has exited and its port is closed.
If a service wrapper started outside the service, end it first. Then, in a session with a tray icon,
choose **Stop proxy** in the tray menu and select **Install update** again; a plain retry can meet
the runtime the app has already brought back. Without a tray icon, there is no tray Stop control:
use the terminal update command described below to finish the update without the app window. If it
exits 0, complete any Windows restart it requests, then quit and reopen the Desktop app to load the
updated version. If it exits 2, follow the recovery action it reports, then check the running version
with `ocx status`; once recovery succeeds, quit and reopen the Desktop app.
AppImage installations have no `ocx update --desktop` path; use the app's own updater only.
The app also brings back the proxy it stopped for
the install, so a failed update does not leave Codex without one. This page also works on Linux when the
desktop has no tray icon. A normal browser dashboard manages the package installation
on that proxy instead.

Updates are verified with the
project's signed updater public key before installation. On macOS, in-app updates download
`OpenCodex-<version>-macos.app.tar.gz`; the DMG is for the first installation.
A new release is published only with a signed manifest that covers Windows, macOS, AppImage and
Debian.

You can also update without the app window, for example over SSH, with the installation's own
`ocx` signed in as the account that runs OpenCodex:

- Windows, from an elevated terminal: `"C:\Program Files\OpenCodex\ocx.exe" update --desktop`
  (adjust the folder if you installed elsewhere);
- macOS: `/Applications/OpenCodex.app/Contents/MacOS/ocx update --desktop`;
- Linux, Debian package, as root or with non-interactive `sudo` allowed: `/usr/bin/ocx update --desktop`.

A service, a SYSTEM scheduled task or another account has its own OpenCodex home, does not find
this proxy, and would leave it running the old version. The command considers stable releases only,
even when **Get preview updates** is on in the tray menu. Add `--tag preview` to include signed
previews for that run. It verifies the package with the same updater key as the app and with its published SHA-256,
refuses on any mismatch, and installs it: silently on Windows, by swapping the app bundle in one
step on macOS, and through `dpkg` on Linux. It then restarts the proxy that is still running the old
version, through Desktop, the background service or the proxy itself, so that the new version is the
one answering. Add `--check` to only report what is
published, what is running and whether this account can install, and `--json` for a
machine-readable result. Exit code 0 means done or already current; 1 means nothing was installed;
2 means the update is installed but the old proxy is still running (or Windows must restart
first); 3 means the outcome needs a look (an installer that did not finish in time, an interrupted
update, a `dpkg` failure, or a version that could not be confirmed as installed); 77 means this
account lacks the rights to install. A proxy started from
another installation is never stopped; the message names it and says how to restart it. The tray
app itself keeps running its previous version until you quit and reopen it. An AppImage is updated
by the app's own updater only.

If you installed an MSI by hand, the old proxy keeps serving until it restarts. `ocx status`
run with the installation's own `ocx` then says that the installed version is newer than the
running proxy and prints the command that replaces it (see below).

### When the app and the proxy run different versions

The desktop app does not attach to a proxy that runs a different OpenCodex version than the one
it bundles, because its dashboard would then drive a runtime it was not built for. Instead the
startup page stops at **Attaching**, shows both versions and names the command that fixes this
machine. Run it (the Windows commands are written for PowerShell), then choose **Retry**:

- **On Windows, the proxy is older and is a background service running the separately installed
  `opencodex` package**: `& '<install folder>\ocx.exe' service install` moves the service onto the
  app's own runtime (see below), so later app updates update it too.
- **Elsewhere, or for a native (WinSW) service, the proxy is older and runs from the `opencodex`
  package**: `opencodex update --yes --json --version <app version>`. Unless its JSON result shows both
  `"applied":true` and `"healthy":true`, run `opencodex service restart`. On macOS and Linux both
  commands start with `OCX_NO_DESKTOP_HANDOFF=1`, so they and the service refresh the update runs stay
  with the package rather than the app's `ocx`.

  Taking the proxy over from the app is not a lasting fix for either, because the service starts
  it again at the next sign-in.
- **The proxy is older and is a background service already running the app's bundled `ocx`**:
  `& '<install folder>\ocx.exe' service restart` (on macOS and Linux, the bundled `ocx` path).
- **The proxy is older and no service manages it**: `& '<install folder>\ocx.exe' stop`; the app
  then starts its own proxy.
- **The proxy is older and another running OpenCodex Desktop from this installation started it**:
  choose **Quit** in that app's tray menu, which also stops its proxy. Stopping the proxy alone does
  not last, because that app starts it again.
- **The proxy is newer than the app**: update the app with **Check for Updates…** in the tray menu
  (on Windows also `ocx.exe update --desktop` from an elevated terminal).

When the app cannot tell who runs or supervises the proxy, or no command it could name would work
(for example another installation's app supervises it), it keeps attaching as before and shows the version
warning in the startup details. A proxy shared with a Remote Link Home (a Child's client runtime) is
always attached to.

### The background service uses the app's runtime on Windows

`ocx service install`, `ocx service repair`, `ocx service restart` and the service refresh
after `ocx update` can select a supported Desktop installation for Task Scheduler.
The app stops the service before installing an update and starts it again when it reopens.

For a standard user running without elevation, discovery checks the machine registry first,
then the user's registry. The Desktop path must pass ownership and write permission checks
that allow the current user and system principals. When this path selects Desktop with a
package fallback, the service uses the package runtime if the app's `ocx.exe` is unavailable
for about two minutes or keeps exiting shortly after startup.

For an elevated administrator, an administrator running with a filtered token, or a token
whose privileges cannot be verified, discovery only considers a machine-wide Desktop
installation. Its directories and executables must meet machine ownership and write
permission checks, including a check for create permissions at the drive root. A service
that selects Desktop this way runs without a package fallback. If that Desktop fails
preflight, the command reports the failure.

If no Desktop qualifies, the service uses the installation you invoked. This can keep the
package runtime on a normally configured system drive if the drive root lets standard
users create entries. To select Desktop explicitly, run the installed Desktop's `ocx.exe`
directly with the service command.

Set `OCX_NO_DESKTOP_HANDOFF=1` to skip Desktop discovery or set `OPENCODEX_BUN_PATH` to
choose a runtime explicitly. A native WinSW service and the Codex auto-start shim use
their usual runtime selection.

## Widget

The macOS app includes the OpenCodex WidgetKit extension. See the
[macOS Menu Bar App guide](/guides/macos-menu-bar/) for widget setup and the
local snapshot details.

## Uninstall

Before uninstalling a supported Desktop installation, open **Terminal command** in the
dashboard or tray and choose **Remove terminal command**. Desktop removes only its unchanged
managed configuration. Modified blocks or files are preserved and reported; resolve those
issues before deleting the app. Uninstalling the app directly does not guarantee cleanup
of shell files or the user `Path`. On macOS/Linux, a stale enabled Desktop command record
also blocks eligible npm/pnpm launcher calls if the selected app executable is gone. Repair
or remove the terminal command before deleting the app. `OCX_NO_DESKTOP_HANDOFF=1` permits
one explicit package-launcher invocation; it does not repair the record, shim or PATH.

On macOS, drag `OpenCodex.app` from Applications to the Trash. On Windows, remove
OpenCodex from **Installed apps**. On Debian-based Linux systems, run:

```bash
sudo apt remove opencodex
```

For an AppImage, delete the downloaded file.

If saved menu-bar settings cannot be read, partial edits are refused to preserve the file. Restore the file or explicitly reset the companion settings before editing again.

For Windows update permissions, unattended service repair and PATH warnings, see [update troubleshooting](/troubleshooting/update-failed/).
