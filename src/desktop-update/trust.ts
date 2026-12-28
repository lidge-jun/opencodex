/**
 * Trust and transport constants for the headless Desktop updater (#8246).
 *
 * The public key and feed are the ones the Desktop GUI updater embeds in
 * `desktop/src-tauri/tauri.conf.json` (`plugins.updater`). They are restated here because a
 * compiled `ocx.exe` cannot read the Tauri configuration at run time;
 * `tests/update/update-desktop-headless-release.test.ts` fails if either copy drifts, so the headless path
 * can never verify with a key the GUI would not use.
 */

/** Base64 of the minisign public-key box; byte-identical to `plugins.updater.pubkey`. */
export const DESKTOP_UPDATER_PUBKEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEFDNzZCMDg0NkVCRUJGODEKUldTQnY3NXVoTEIyckhRUXJMOXJRUDR0aHQ2L3pLVHVweXFSc1lzS24vWDNiSUJ5MXJIZmpyb2sK";

/** The published channel the GUI updater checks; identical to `plugins.updater.endpoints[0]`. */
export const DESKTOP_UPDATE_FEED_URL = "https://github.com/lidge-jun/opencodex/releases/latest/download/latest.json";

/**
 * Where the opt-in preview channel learns which previews exist. A published release cannot change its assets and
 * `/releases/latest` never names a prerelease, so no release can point at the newest preview. This list only supplies
 * version numbers: the feed is then the `latest.json` of that preview's own release (`./channel.ts`).
 */
export const DESKTOP_RELEASE_INDEX_URL = "https://github.com/lidge-jun/opencodex/releases.atom";

/** Every request starts on this exact release source. */
export const DESKTOP_RELEASE_ORIGIN = "https://github.com";
export const DESKTOP_RELEASE_PATH_PREFIX = "/lidge-jun/opencodex/releases/";

/** Redirect targets GitHub uses for release assets. Anything else is refused, never widened. */
export const DESKTOP_REDIRECT_HOSTS: readonly string[] = Object.freeze([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
]);

export const DESKTOP_ACQUIRE_LIMITS = Object.freeze({
  maxRedirects: 3,
  /** Implementation maximum for the installer; a Content-Length header is advisory only. */
  maxArtifactBytes: 1024 * 1024 * 1024,
  maxFeedBytes: 256 * 1024,
  /** The release index carries the notes of its ten entries. */
  maxIndexBytes: 8 * 1024 * 1024,
  connectMs: 10_000,
  idleReadMs: 30_000,
  totalMs: 20 * 60_000,
});

/** Exact release asset URL for `name` in this version's release. */
export function desktopAssetUrl(version: string, name: string): string {
  return `${DESKTOP_RELEASE_ORIGIN}${DESKTOP_RELEASE_PATH_PREFIX}download/v${version}/${name}`;
}

/** Exact asset URL a verified release record must name for this version's Windows MSI. */
export function desktopInstallerUrl(version: string): string {
  return desktopAssetUrl(version, `OpenCodex-${version}-windows-x64.msi`);
}
