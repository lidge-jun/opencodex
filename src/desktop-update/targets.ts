/**
 * What each OpenCodex Desktop installation kind installs from the published release (#8246).
 *
 * Every kind reads the same `latest.json` and the same updater key; they differ in the feed entry,
 * the exact release asset, the file name the release signer signs, and the payload's container
 * magic. The Windows target reproduces the original MSI rules unchanged. The AppImage is updated only
 * by the app itself; its target exists for the release check (`scripts/desktop-update-feed.ts`).
 */
import type { DesktopRefusalCode } from "./release";

export type DesktopInstallKind = "msi" | "app-bundle" | "deb" | "appimage";

export interface DesktopTarget {
  kind: DesktopInstallKind;
  /** The `latest.json` platform key this installation reads. */
  feedKey: string;
  /** Installer-specific keys the GUI updater would prefer; when present they must name the same asset. */
  alternateKeys: readonly string[];
  assetName(version: string): string;
  /** Whether the signed trusted comment's `file:` names this target's payload for `version`. */
  signedFileMatches(file: string, version: string): boolean;
  isPayload(bytes: Uint8Array): boolean;
  payloadRefusal: DesktopRefusalCode;
  /** Words used in refusals: "Windows installer", "macOS app archive", "Debian package". */
  label: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function startsWith(bytes: Uint8Array, magic: readonly number[], offset = 0): boolean {
  return bytes.byteLength >= offset + magic.length && magic.every((byte, index) => bytes[offset + index] === byte);
}

const MSI_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const GZIP_MAGIC = [0x1f, 0x8b];
/** "!<arch>\n" followed by the first member name, which a Debian package requires to be debian-binary. */
const DEB_MAGIC = [...new TextEncoder().encode("!<arch>\ndebian-binary")];
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];
/** "AI" and the format version 2, in the ELF header's padding. */
const APPIMAGE_MAGIC = [0x41, 0x49, 0x02];

export const WINDOWS_MSI_TARGET: DesktopTarget = Object.freeze({
  kind: "msi",
  feedKey: "windows-x86_64",
  alternateKeys: Object.freeze(["windows-x86_64-msi"]),
  assetName: (version: string) => `OpenCodex-${version}-windows-x64.msi`,
  // The release signs the full version in the name, prereleases included (only the WiX
  // ProductVersion inside the package is reduced to the numeric core).
  signedFileMatches: (file: string, version: string) =>
    new RegExp(`^OpenCodex_${escapeRegExp(version)}_x64_[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*\\.msi$`).test(file),
  isPayload: (bytes: Uint8Array) => startsWith(bytes, MSI_MAGIC),
  payloadRefusal: "not_msi",
  label: "Windows installer",
}) as DesktopTarget;

/**
 * The macOS app archive. One universal archive is published under both darwin keys. Its signed
 * name carries no version, so the version is bound after extraction by the bundle's own
 * Info.plist and signature (`./macos.ts`) before any staged code runs.
 */
export function macosTarget(arch: string = process.arch): DesktopTarget {
  const feedKey = arch === "arm64" ? "darwin-aarch64" : "darwin-x86_64";
  return Object.freeze({
    kind: "app-bundle",
    feedKey,
    alternateKeys: Object.freeze([`${feedKey}-app`]),
    assetName: (version: string) => `OpenCodex-${version}-macos.app.tar.gz`,
    signedFileMatches: (file: string) => file === "OpenCodex.app.tar.gz",
    isPayload: (bytes: Uint8Array) => startsWith(bytes, GZIP_MAGIC),
    payloadRefusal: "payload_type",
    label: "macOS app archive",
  }) as DesktopTarget;
}

/** The x86-64 Debian package; the AppImage entry (`linux-x86_64`) is never taken for it. */
export function debTarget(): DesktopTarget {
  return Object.freeze({
    kind: "deb",
    feedKey: "linux-x86_64-deb",
    alternateKeys: Object.freeze([]),
    assetName: (version: string) => `OpenCodex-${version}-linux-amd64.deb`,
    signedFileMatches: (file: string, version: string) => file === `OpenCodex_${version}_amd64.deb`,
    isPayload: (bytes: Uint8Array) => startsWith(bytes, DEB_MAGIC),
    payloadRefusal: "payload_type",
    label: "Debian package",
  }) as DesktopTarget;
}

/** The x86-64 AppImage under the plain Linux key, which the app's own updater reads. */
export function appImageTarget(): DesktopTarget {
  return Object.freeze({
    kind: "appimage",
    feedKey: "linux-x86_64",
    alternateKeys: Object.freeze(["linux-x86_64-appimage"]),
    assetName: (version: string) => `OpenCodex-${version}-linux-x86_64.AppImage`,
    signedFileMatches: (file: string, version: string) => file === `OpenCodex_${version}_amd64.AppImage`,
    isPayload: (bytes: Uint8Array) => startsWith(bytes, ELF_MAGIC) && startsWith(bytes, APPIMAGE_MAGIC, 8),
    payloadRefusal: "payload_type",
    label: "Linux AppImage",
  }) as DesktopTarget;
}
