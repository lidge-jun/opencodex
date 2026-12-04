import type { Channel, Installer, InstallOwnership } from "./index";

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  channel: Channel;
  installer: Installer;
  updateAvailable: boolean;
  canUpdate: boolean;
  command: string;
  releaseNotesUrl: string;
  reason?: string;
}

export interface UpdateCheckDeps {
  currentVersion: () => string;
  detectInstall: () => Installer;
  detectInstallOwnership?: () => InstallOwnership;
  latestVersion: (tag: Channel) => string | null;
  /** True when this process runs from a release directory deployed by an external updater. */
  managedReleaseDirectory?: () => boolean;
  miseUpdateCommand?: (ownership: InstallOwnership) => string | null;
  /** The Debian package owning a standalone executable (src/update/deb-ownership.ts); absent checks nothing. */
  debPackage?: () => string | null;
}
