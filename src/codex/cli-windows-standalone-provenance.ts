import { lstatSync, readlinkSync } from "node:fs";
import { win32 } from "node:path";
import { parseStrictSemver } from "../lib/strict-semver";
import { inspectWindowsInstallationFiles } from "./windows-installation-files";

/**
 * OpenAI's standalone Windows installer (scripts/install/install.ps1 in openai/codex)
 * publishes `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin` as a junction to
 * `<CODEX_HOME>\packages\standalone\current\bin`. `current` is itself a junction to
 * `releases\<version>-<target>`, whose `codex-package.json` records the installed version.
 * The native reader refuses reparse points, so both junctions are read by name while the
 * reader holds their parent directory open, then read again after the release files are held.
 */
const CURRENT_BIN_SUFFIX = "\\current\\bin";
const STANDALONE_ROOT_SUFFIX = "\\packages\\standalone";
const MAX_PACKAGE_MANIFEST_BYTES = 64 * 1024;

export interface WindowsStandaloneCodexInstall {
  readonly version: string;
}

export interface WindowsStandaloneInspectionDeps {
  readonly readJunction?: (path: string) => string | null;
  readonly inspectFiles?: typeof inspectWindowsInstallationFiles;
}

/** The installer's default visible bin directory, from the known folder rather than the environment. */
export async function defaultWindowsStandaloneCodexBinDir(): Promise<string | null> {
  try {
    const { resolveWindowsLocalAppData } = await import("./windows-local-appdata");
    const localAppData = resolveWindowsLocalAppData(() => {
      throw new Error("Windows LocalAppData known-folder lookup is unavailable.");
    });
    return win32.join(localAppData, "Programs", "OpenAI", "Codex", "bin");
  } catch {
    return null;
  }
}

function readJunctionTarget(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? win32.normalize(readlinkSync(path)) : null;
  } catch {
    return null;
  }
}

function isDriveAbsolute(path: string): boolean {
  return /^[A-Za-z]:\\/.test(path);
}

function parsePackageManifest(bytes: Uint8Array, releaseName: string): WindowsStandaloneCodexInstall | null {
  let manifest: unknown;
  try {
    manifest = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return null;
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null;
  const { layoutVersion, version, target, entrypoint } = manifest as Record<string, unknown>;
  if (layoutVersion !== 1 || entrypoint !== "bin/codex.exe") return null;
  if (typeof version !== "string" || typeof target !== "string" || !parseStrictSemver(version, 96)) return null;
  // The installer names each release directory after its manifest.
  if (`${version}-${target}` !== releaseName) return null;
  return { version };
}

/**
 * Recognize the standalone installer's layout behind `visibleBinDir` and read the selected
 * release version. Read-only: nothing is executed, and any other layout returns null.
 */
export async function inspectWindowsStandaloneCodexInstall(
  visibleBinDir: string,
  deps: WindowsStandaloneInspectionDeps = {},
): Promise<WindowsStandaloneCodexInstall | null> {
  const inspectFiles = deps.inspectFiles ?? inspectWindowsInstallationFiles;
  const readJunction = deps.readJunction ?? readJunctionTarget;
  const readJunctionUnderHeldParent = async (path: string): Promise<string | null> => {
    let target: string | null = null;
    const held = await inspectFiles([{
      path: win32.dirname(path), maxBytes: 0, metadataOnly: true, directory: true, requireCanonicalPath: true,
    }], () => {
      target = readJunction(path);
      return target !== null;
    });
    return held.kind === "observed" ? target : null;
  };

  const binDir = win32.normalize(visibleBinDir);
  if (!isDriveAbsolute(binDir)) return null;
  const currentBinDir = await readJunctionUnderHeldParent(binDir);
  if (!currentBinDir || !isDriveAbsolute(currentBinDir)
    || !currentBinDir.toLowerCase().endsWith(STANDALONE_ROOT_SUFFIX + CURRENT_BIN_SUFFIX)) return null;
  const standaloneRoot = currentBinDir.slice(0, -CURRENT_BIN_SUFFIX.length);
  const currentDir = win32.join(standaloneRoot, "current");
  const releaseDir = await readJunctionUnderHeldParent(currentDir);
  if (!releaseDir
    || win32.dirname(releaseDir).toLowerCase() !== win32.join(standaloneRoot, "releases").toLowerCase()) return null;

  const observed = await inspectFiles([
    { path: win32.join(releaseDir, "codex-package.json"), maxBytes: MAX_PACKAGE_MANIFEST_BYTES, requireCanonicalPath: true },
    { path: win32.join(releaseDir, "bin", "codex.exe"), maxBytes: 0, metadataOnly: true, requireCanonicalPath: true },
  ], () => readJunction(binDir) === currentBinDir && readJunction(currentDir) === releaseDir);
  if (observed.kind !== "observed") return null;
  return parsePackageManifest(observed.files[0]!.bytes, win32.basename(releaseDir));
}
