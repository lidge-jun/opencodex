/**
 * Headless update of a macOS OpenCodex Desktop bundle (`ocx update --desktop`, #8246).
 *
 * The verified archive is unpacked from memory (`./archive.ts`) into a private stage directory
 * beside the installed bundle, on the same volume. Before any staged code runs, the staged
 * bundle's own Info.plist must name this app and exactly the announced version (the archive's
 * signed name carries no version, so this is the version binding) and `codesign` must accept
 * it, with the installed bundle's Team ID when it has one. Only then is the staged `ocx` asked for
 * its version. The installed and staged bundles are exchanged with one `renamex_np(RENAME_SWAP)`,
 * so the application path always holds a complete bundle; a volume that cannot swap refuses
 * before anything changes. A journal in the stage directory records each step durably, and the
 * next apply under the installation lease finishes or undoes an interrupted one. `--check` only
 * reports what it would recover.
 */
import { posix } from "node:path";
import type { ApplyInput, ApplyOutcome, Capability, PayloadApplier, PendingRecovery, RecoveryResult } from "./apply";
import { macosTarget } from "./targets";

// A macOS bundle path is POSIX on every host this module is tested or compiled on.
const { basename, dirname, join } = posix;

export const MAC_BUNDLE_ID = "com.opencodex.desktop";
export const MAC_EXECUTABLE = "opencodex-desktop";
export const STAGE_PREFIX = ".ocx-desktop-update-";
export const STAGE_PATTERN = /^\.ocx-desktop-update-[0-9a-f]{32}$/;
export const JOURNAL = "transaction.json";
export const JOURNAL_SCHEMA = "ocx.desktop.update-transaction/1";
const STAGED_APP = "OpenCodex.app";

export interface MacDesktopInstall {
  platform: "macos";
  kind: "app-bundle";
  appPath: string;
  ocx: string;
  desktopExe: string;
}

export interface MacInstallProbe {
  platform?: NodeJS.Platform;
  standalone?: boolean;
  execPath?: string;
  realpath?: (path: string) => string;
  exists?: (path: string) => boolean;
  bundleInfo?: (appPath: string) => BundleInfo | null;
}

export interface BundleInfo {
  id: string | null;
  version: string | null;
  executable: string | null;
}

/** A compiled `ocx` at `<X>.app/Contents/MacOS/ocx` of an OpenCodex Desktop bundle. */
export function macDesktopInstall(probe: MacInstallProbe, defaults: Required<Omit<MacInstallProbe, "platform" | "standalone" | "execPath">>): MacDesktopInstall | null {
  if (probe.platform !== "darwin" || !probe.standalone || !probe.execPath) return null;
  let exe: string;
  try { exe = (probe.realpath ?? defaults.realpath)(probe.execPath); } catch { return null; }
  if (basename(exe) !== "ocx") return null;
  const macos = dirname(exe);
  const contents = dirname(macos);
  const appPath = dirname(contents);
  if (basename(macos) !== "MacOS" || basename(contents) !== "Contents" || !appPath.endsWith(".app") || !appPath.startsWith("/")) return null;
  const desktopExe = join(macos, MAC_EXECUTABLE);
  if (!(probe.exists ?? defaults.exists)(desktopExe)) return null;
  const info = (probe.bundleInfo ?? defaults.bundleInfo)(appPath);
  if (info?.id !== MAC_BUNDLE_ID || info.executable !== MAC_EXECUTABLE) return null;
  return { platform: "macos", kind: "app-bundle", appPath, ocx: exe, desktopExe };
}

export interface RunResult { code: number | null; stdout: string; stderr: string }

export interface MacApplierDeps {
  arch: string;
  run(file: string, args: readonly string[], timeoutMs: number): Promise<RunResult>;
  bundleInfo(appPath: string): BundleInfo | null;
  /** Whether this process may rename entries in `path` (a directory). */
  writable(path: string): boolean;
  /** Create `<parent>/<name>` (mode 0700, exclusive) and make the entry durable in `parent`. */
  createStage(parent: string, name: string): void;
  randomHex(): string;
  list(parent: string): string[];
  isOwnDirectory(path: string): boolean;
  /** Durably replace `<dir>/transaction.json` (temp file, fsync, rename, fsync dir). */
  writeJournal(dir: string, journal: Journal): void;
  readJournal(dir: string): Journal | null;
  remove(path: string): void;
  extract(bytes: Uint8Array, destination: string): Promise<void>;
  /** Exchange two directory entries atomically; throws with `code` ENOTSUP/EINVAL when unsupported. */
  swap(left: string, right: string): void;
  readVersion(ocx: string): Promise<string | null>;
  lease(lockPath: string): { release(): void } | null;
}

export interface Journal {
  schema: typeof JOURNAL_SCHEMA;
  state: "staging" | "swapping" | "swapped" | "committed";
  appPath: string;
  target: string;
  previousVersion: string;
  /** Whether `codesign --verify` accepted the installed bundle before the update (absent: assume it did). */
  previousVerified?: boolean;
}

const CODESIGN = "/usr/bin/codesign";
const XATTR = "/usr/bin/xattr";
const TOOL_TIMEOUT_MS = 120_000;

/** `TeamIdentifier=...` from `codesign -dv`; null for ad-hoc or unsigned code. */
export function parseTeamIdentifier(stderr: string): string | null {
  const match = /^TeamIdentifier=(.+)$/m.exec(stderr);
  const team = match?.[1]?.trim();
  return team && team !== "not set" ? team : null;
}

async function teamOf(deps: MacApplierDeps, app: string): Promise<{ signed: boolean; team: string | null }> {
  const shown = await deps.run(CODESIGN, ["-dv", "--verbose=2", app], TOOL_TIMEOUT_MS);
  return { signed: shown.code === 0, team: shown.code === 0 ? parseTeamIdentifier(shown.stderr) : null };
}

function stopped(outcome: Extract<ApplyOutcome, { kind: "stopped" }>["outcome"], exitCode: number, reason: string | null, message: string, backup: string | null = null): ApplyOutcome {
  return { kind: "stopped", outcome, exitCode, reason, message, installer: null, backup };
}

export function macApplier(install: MacDesktopInstall, deps: MacApplierDeps): PayloadApplier {
  const parent = dirname(install.appPath);
  const lockPath = join(parent, ".ocx-desktop-update.lock");

  /** Leftover stages; throws when the folder cannot be listed (never read as "none"). */
  function stages(): string[] {
    const names = deps.list(parent);
    return names.filter(name => name.startsWith(STAGE_PREFIX) && name !== ".ocx-desktop-update.lock").map(name => join(parent, name));
  }

  /** Read-only classification of one leftover stage. */
  function classify(stage: string): { journal: Journal | null; state: string; detail: string } {
    if (!STAGE_PATTERN.test(basename(stage)) || !deps.isOwnDirectory(stage)) {
      return { journal: null, state: "unrecognized", detail: "not a stage directory this account's updater created; left untouched" };
    }
    const journal = deps.readJournal(stage);
    if (!journal) return { journal: null, state: "unrecognized", detail: "no readable transaction record; left untouched" };
    if (journal.appPath !== install.appPath) return { journal: null, state: "unrecognized", detail: `belongs to ${journal.appPath}; left untouched` };
    return { journal, state: journal.state, detail: `update to ${journal.target} from ${journal.previousVersion}` };
  }

  function uninspectable(error: unknown): PendingRecovery {
    return { stage: parent, state: "uninspectable", detail: `interrupted updates beside ${install.appPath} could not be checked (${error instanceof Error ? error.message : String(error)})` };
  }

  return {
    target: macosTarget(deps.arch),
    runtimeHandoff: "restart",

    async capability(): Promise<Capability> {
      const ok = deps.writable(parent) && deps.writable(install.appPath);
      return ok
        ? { supported: true, elevation: "not-required", reason: null }
        : { supported: true, elevation: "unavailable", reason: `this account cannot replace ${install.appPath}` };
    },

    pendingRecovery(): PendingRecovery[] {
      let found: string[];
      try { found = stages(); } catch (error) { return [uninspectable(error)]; }
      return found.map(stage => { const c = classify(stage); return { stage, state: c.state, detail: c.detail }; });
    },

    async recover(log): Promise<RecoveryResult> {
      const unresolved: PendingRecovery[] = [];
      const restored: string[] = [];
      const signatureHolds = async (app: string) => (await deps.run(CODESIGN, ["--verify", "--deep", "--strict", app], TOOL_TIMEOUT_MS)).code === 0;
      let found: string[];
      try { found = stages(); } catch (error) { return { unresolved: [uninspectable(error)], restored }; }
      for (const stage of found) {
        const c = classify(stage);
        const journal = c.journal;
        if (!journal) { unresolved.push({ stage, state: c.state, detail: c.detail }); continue; }
        const staged = join(stage, "new", STAGED_APP);
        const info = deps.bundleInfo(install.appPath);
        const stagedInfo = deps.bundleInfo(staged);
        // Which bundle sits where is read from the bundles themselves, never from the journal alone,
        // and nothing is removed unless the installed bundle is whole (its signature holds).
        const installedPrevious = info?.id === MAC_BUNDLE_ID && info.version === journal.previousVersion;
        const installedTarget = info?.id === MAC_BUNDLE_ID && info.version === journal.target;
        const stagedPrevious = stagedInfo?.id === MAC_BUNDLE_ID && stagedInfo.version === journal.previousVersion;
        const keep = (why: string) => unresolved.push({ stage, state: journal.state, detail: `${c.detail}: ${why}; both bundles were kept` });
        try {
          if (installedPrevious && !stagedPrevious) {
            // Never replaced, or already put back: the stage holds only the new bundle.
            if (journal.previousVerified !== false && !(await signatureHolds(install.appPath))) { keep("the installed bundle's signature does not hold"); continue; }
            deps.remove(stage);
            log(`Removed an unfinished update stage (${stage}); ${install.appPath} is still ${journal.previousVersion}.`);
          } else if (installedTarget && stagedPrevious && journal.state === "committed") {
            if (!(await signatureHolds(install.appPath))) { keep("the installed bundle's signature does not hold"); continue; }
            deps.remove(stage);
            log(`Removed the previous bundle kept by a completed update (${stage}).`);
          } else if (installedTarget && stagedPrevious) {
            // Swapped but never confirmed: undo it; the next run installs again from scratch.
            if (journal.previousVerified !== false && !(await signatureHolds(staged))) { keep("the previous bundle's signature does not hold"); continue; }
            deps.swap(staged, install.appPath);
            deps.writeJournal(stage, { ...journal, state: "staging" });
            deps.remove(stage);
            restored.push(install.appPath);
            log(`Restored ${install.appPath} ${journal.previousVersion} from an update that was interrupted before it was confirmed.`);
          } else {
            keep("neither bundle matches the record");
          }
        } catch (error) {
          keep(`recovery failed (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      return { unresolved, restored };
    },

    lease: () => deps.lease(lockPath),

    async apply(input: ApplyInput): Promise<ApplyOutcome> {
      const target = input.candidate.version;
      const installed = deps.bundleInfo(install.appPath);
      if (installed?.id !== MAC_BUNDLE_ID || !installed.version) {
        return stopped("failed", 1, "installed_bundle", `${install.appPath} no longer reads as an OpenCodex Desktop bundle. Nothing was changed.`);
      }
      const previousVerified = (await deps.run(CODESIGN, ["--verify", "--deep", "--strict", install.appPath], TOOL_TIMEOUT_MS)).code === 0;
      const stage = join(parent, `${STAGE_PREFIX}${deps.randomHex()}`);
      const journal: Journal = { schema: JOURNAL_SCHEMA, state: "staging", appPath: install.appPath, target, previousVersion: installed.version, previousVerified };
      const discard = () => { try { deps.remove(stage); } catch { /* reported by the next run's recovery */ } };
      try {
        deps.createStage(parent, basename(stage));
        deps.writeJournal(stage, journal);
      } catch (error) {
        return stopped("failed", 1, "stage", `The update could not be staged beside ${install.appPath} (${error instanceof Error ? error.message : String(error)}). Nothing was changed.`);
      }
      const staged = join(stage, "new", STAGED_APP);
      try {
        deps.createStage(stage, "new");
        input.log("Unpacking the verified app archive…");
        await deps.extract(input.bytes, join(stage, "new"));
        const info = deps.bundleInfo(staged);
        if (info?.id !== MAC_BUNDLE_ID || info.executable !== MAC_EXECUTABLE) {
          discard();
          return stopped("refused", 1, "bundle_identity", "The verified archive does not contain the OpenCodex Desktop bundle. Nothing was installed.");
        }
        if (info.version !== target) {
          discard();
          return stopped("refused", 1, "bundle_version", `The verified archive contains OpenCodex Desktop ${info.version ?? "of no version"}, not the announced ${target}. Nothing was installed.`);
        }
        const verified = await deps.run(CODESIGN, ["--verify", "--deep", "--strict", staged], TOOL_TIMEOUT_MS);
        if (verified.code !== 0) {
          discard();
          return stopped("refused", 1, "code_signature", "macOS did not accept the staged bundle's code signature. Nothing was installed.");
        }
        const [before, after] = [await teamOf(deps, install.appPath), await teamOf(deps, staged)];
        if (before.team !== null && after.team !== before.team) {
          discard();
          return stopped("refused", 1, "signer_changed", `The staged bundle is signed by ${after.team ?? "no team"}, not ${before.team} like the installed one. Nothing was installed.`);
        }
        const stagedVersion = await deps.readVersion(join(staged, "Contents", "MacOS", "ocx"));
        if (stagedVersion !== target) {
          discard();
          return stopped("refused", 1, "staged_version", `The staged ocx reports ${stagedVersion ?? "no version"}, not ${target}. Nothing was installed.`);
        }
        // Downloaded bytes carry no quarantine attribute; clear any a filesystem layer added.
        await deps.run(XATTR, ["-dr", "com.apple.quarantine", staged], TOOL_TIMEOUT_MS).catch(() => undefined);
      } catch (error) {
        discard();
        return stopped(error instanceof Error && error.name === "ArchiveRefusal" ? "refused" : "failed", 1, "unpack",
          `The app archive could not be unpacked safely (${error instanceof Error ? error.message : String(error)}). Nothing was installed.`);
      }

      try {
        deps.writeJournal(stage, { ...journal, state: "swapping" });
        deps.swap(staged, install.appPath);
      } catch (error) {
        const code = (error as { code?: string }).code;
        discard();
        if (code === "ENOTSUP" || code === "EINVAL") {
          return stopped("refused", 1, "swap_unsupported", `The volume holding ${install.appPath} cannot exchange two folders atomically. Nothing was installed; update from the app (tray → Check for Updates).`);
        }
        return stopped("failed", 1, "swap", `${install.appPath} could not be replaced (${error instanceof Error ? error.message : String(error)}). Nothing was installed.`);
      }
      // From here `staged` holds the previous bundle.
      try { deps.writeJournal(stage, { ...journal, state: "swapped" }); } catch { /* recovery reads the bundles themselves */ }
      const readBack = await deps.readVersion(install.ocx);
      if (readBack !== target) {
        try {
          deps.swap(staged, install.appPath);
          deps.writeJournal(stage, { ...journal, state: "staging" });
          discard();
          return stopped("rolled-back", 1, "installed_version",
            `The new bundle's ocx reported ${readBack ?? "no version"} after the swap, so ${install.appPath} ${installed.version} was put back.`);
        } catch (error) {
          return stopped("recovery-required", 3, "rollback_failed",
            `The new bundle's ocx reported ${readBack ?? "no version"} and putting ${installed.version} back failed (${error instanceof Error ? error.message : String(error)}). The previous bundle is at ${staged}.`, staged);
        }
      }
      try { deps.writeJournal(stage, { ...journal, state: "committed" }); } catch { /* the bundle reads back as the target; recovery confirms it */ }
      return {
        kind: "installed", installer: null, backup: staged, rebootRequired: false,
        finalize: keepBackup => { if (!keepBackup) discard(); },
      };
    },

    restartAdvice: () => `quit and reopen OpenCodex Desktop, or run "${install.ocx}" update --desktop`,
  };
}
