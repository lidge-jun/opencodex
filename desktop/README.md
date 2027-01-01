# OpenCodex desktop shell

The Tauri shell attaches to the local OpenCodex proxy and keeps the dashboard
in the proxy's loopback origin. During development:

```sh
bun run prepare-sidecar
bun run prepare-widget
bunx tauri dev
```

The sidecar is generated from the repository's standalone binary build and is
not checked into git. That build also stages the target-matching native keyring addon
under `keyring/`; Tauri copies it as a resource because Bun cannot load a `.node` addon
from the compiled executable's virtual filesystem. Universal macOS preparation requires
both Darwin optional packages (`bun install --frozen-lockfile --os=darwin --cpu=*`).

The macOS tray panel is a SwiftUI/AppKit static library built from
`app/Sources/NativeTray` by the Rust build script and linked into this process.
Open `app/Package.swift` in Xcode to build the `NativeTray` and `NativeTrayTests`
schemes alongside the widget. macOS release builds need Xcode 26 or later for
Apple Liquid Glass; the application deployment target remains macOS 13.

The [CI workflow](../.github/workflows/ci.yml) uses a stub sidecar and placeholder
resources for the `desktop-shell` job's Rust checks. When `needs.changes.outputs.desktop`
is true, the job also builds the dashboard and sidecar and runs the
[Linux end-to-end check](scripts/linux-packaged-e2e.ts) on the extracted AppImage
and Debian package. It times extraction and startup until the
window is visible and the bundled proxy reports the expected identity and version.
It records process-tree RSS at that point. The session has no tray, so closing
the window must shut down the app and sidecar.

To compare memory with the dashboard open and hidden, use a desktop with a working
tray. Close the dashboard window to hide it while the proxy keeps running. Choose
**Open Dashboard** from the tray menu to reopen the main window. When the proxy is
connected, choose **Show Usage** from the tray menu on any platform. A left click
toggles the popup on Windows. On Linux it opens the menu, and on macOS the menu
can open before the app receives the click.

For a macOS release build, prepare the sidecar and WidgetKit extension before invoking
Tauri:

```sh
bun run prepare-sidecar
bun run prepare-widget
bunx tauri build
```

## Building locally without signing keys

`bunx tauri build` always produces the updater archive and then refuses to finish without
`TAURI_SIGNING_PRIVATE_KEY`, so a local build ends on `A public key has been found, but no private
key` **after** writing `OpenCodex.app` and the dmg. That exit code is right for a release and
misleading on a workstation.

```sh
bun run build:local
```

This asks for the host platform's installable bundles only (app and dmg on macOS, msi and nsis
setup exe on Windows, AppImage and deb on Linux), so no updater archive is produced and none is
expected to be signed. Each format is attempted in its own invocation: a format this machine
cannot bundle (for example an AppImage when a linuxdeploy dependency is missing) fails on its own
line without destroying the formats that do build, the failing format is retried once with
`--verbose` so the bundler's own diagnostics are visible, and the summary prints every format's
outcome beside the artifacts that were produced. The exit code is non-zero if any format failed.
The release path below is unchanged: a published
updater artifact still has to be signed.

## Release packaging and updates

The release workflow builds a macOS DMG, Windows MSI, Linux AppImage, and Debian package.
It collects the platform artifacts beside checksum files and creates `latest.json` for the
Tauri updater. The public updater key and endpoint live in `src-tauri/tauri.conf.json`;
the private key must never be committed. The manifest is generated only when the updater
key secret is configured and then requires all four platforms to be signed. A release cannot be
published without it, and every signature must name the release version (Tauri CLI 2.12 or newer).
Previews use the same feed file inside their own release, see
[desktop update channels](../structure/ops/desktop-update-channels.md).

To package locally:

```sh
bun run build:gui
cd desktop
bun install --frozen-lockfile
bun run prepare-sidecar
bun run prepare-widget
bunx tauri build --ci --bundles app,dmg
```

Release signing is supplied through environment variables:

```sh
export TAURI_SIGNING_PRIVATE_KEY="..."
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="..."
export APPLE_CERTIFICATE="..."
export APPLE_CERTIFICATE_PASSWORD="..."
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"
export APPLE_ID="..."
export APPLE_PASSWORD="..."
export APPLE_TEAM_ID="..."
export MACOS_SIGN_IDENTITY="$APPLE_SIGNING_IDENTITY"
```

Generate a Tauri updater key pair with:

```sh
bunx tauri signer generate
```

Keep the private key in a local secret store.

When configured for release signing, the [release workflow](../.github/workflows/release.yml)
requests Authenticode signatures through SignPath for the Windows MSI and its
bundled executables. If signing is skipped or fails, the MSI can ship without
an Authenticode signature. The Tauri updater signature is still required.
