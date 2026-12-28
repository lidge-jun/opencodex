# Desktop update channels

Which release the desktop app and `ocx update --desktop` may offer, and how previews reach a person who asked for them.
Supervision and the installation itself are in [desktop supervision](desktop-supervision.md) and the
[desktop shell](../desktop-shell.md).

## Stable is the default

The configured feed is `/releases/latest/download/latest.json`, the only endpoint in `plugins.updater` of
`desktop/src-tauri/tauri.conf.json`. GitHub never names a prerelease there. If that feed ever announced one, both clients
refuse it. On this channel neither client requests anything about previews.

## Opting in to previews

- The app: the tray item **Get preview updates**. The choice is the marker file `preview-updates` in the desktop
  configuration directory (`desktop/src-tauri/src/marker_preference.rs`). No file means stable.
- The command: `ocx update --desktop --tag preview`, for that run only.

Installing a preview by hand does not opt in, and neither client reads the other's choice. A Home never opts a linked
Child in. A Home that runs a preview gets `version_mismatch` from a Child, which it reports as `target-mismatch`.

## Finding a preview

GitHub makes a published release immutable, so no release asset can point at the newest preview. Every preview release
already carries its own signed `latest.json`, and only its version has to be found.
`src/desktop-update/channel.ts` and `desktop/src-tauri/src/updater_channel.rs` follow the same steps:

1. Read the stable feed. A failure ends the check.
2. Read `https://github.com/lidge-jun/opencodex/releases.atom` and keep the tags `vX.Y.Z-preview.YYYYMMDD[.N]` that are
   newer than both the installed and the stable version.
3. Newest first, read `/releases/download/v<version>/latest.json`. A 404 moves on to the next one: the list also names
   tags whose release is still a draft, for example a [held](release-promotion.md) one. The feed must name that version.
4. Offer that preview, or else the stable release. When step 2 or 3 fails, a newer stable release is still offered.
   Otherwise the check fails.

The list is not trusted. It supplies version numbers and no URL, key or signature, and a stale list can only withhold an
update. It holds the ten newest entries. An answer that is not the complete list of this repository, such as an error
page, counts as a failure of step 2.

## What is checked before an update is offered

The trusted comment of a minisign signature has a signature of its own, so it is verified against the updater key
(`src/update/minisign.mjs` in the command, `signed_comment` in the app) before anything is downloaded. It must name this
version (`version:`) and this installation's package (`file:`), and the feed
must name the exact release asset. The package signature is verified after the download. The command always compares the
published SHA-256 too, and the app does so on the preview channel. All requests are HTTPS, and redirects may only lead to
this repository's releases or GitHub's two asset hosts.

Releases up to v2.100.38 sign no version. The clients refuse to install such a release, and report "up to date" while it
is not newer than the installed one.

## Changing the channel in the app

`CheckGeneration::change_channel` in `desktop/src-tauri/src/updater.rs` runs under the lock that orders checks and
installations. In one step it saves the choice, makes running checks stale and withdraws the pending update from the
tray, the update page and the dashboard badge. An open update page is told about every change of the update state
(`announce_update_status` in `desktop/src-tauri/src/window.rs`), and shows a failed check only until another check or a
change of channel replaces it. The tray and the page are drawn a moment later, so a click names the version it was made on,
and `claim_install` refuses it when another version is pending by then. A new check starts afterwards. The tray says "Up to date" only once a check
has found nothing, so a failed one leaves "Check for Updates…". While an update is installing the choice cannot change
and the tray item is disabled.

A person who opts out keeps the installed preview until a stable release is newer. `X.Y.Z` is newer than each of its own
previews, and the MSI and Debian installers both replace a preview with it.

## Release check

`scripts/desktop-update-feed.ts` runs in `verify-release` of `.github/workflows/release.yml`, before npm publish and
before the release is public. It applies
the clients' rules to the bundle's feed for all five entries: Windows, both macOS architectures, AppImage and Debian.

| Run | No feed (no updater key) | Signatures without a version |
| --- | --- | --- |
| Release | refused | refused |
| Dry run | allowed | refused |
| Resume after npm publish | warning | warning |

A resume builds its original source again, which can predate signed versions. Clients that require one are newer than
that release and are never offered it. Anything else wrong with a feed is refused in every run.

The version comes from `tauri build` of `@tauri-apps/cli` 2.12 or newer, and from `tauri signer sign --app-version` when
`scripts/ci/apply-signed-windows-artifact.ps1` signs the Authenticode-signed MSI again. A source with an older CLI cannot
be released by an ordinary run.

Apps up to v2.100.38 only know the stable feed. They reach the preview channel after one stable update.

Tests: `tests/update/update-desktop-channel.test.ts`, `tests/ci-workflows/desktop-update-feed.test.ts`,
`desktop/src-tauri/src/updater_channel_tests.rs` and `desktop/src-tauri/src/updater_switch_tests.rs`.
