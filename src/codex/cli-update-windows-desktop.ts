import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { getConfigDir } from "../config/paths";
import { CODEX_CLI_VERSION_MANAGER_ROOT_ENV_SLOTS } from "../update/codex-cli-update-launch-policy.mjs";
import type { CodexCliInstallProvenanceDeps } from "./cli-install-provenance";
import { WINDOWS_NPM_LAUNCHERS } from "./cli-update-windows-layout";
import { inspectWindowsInstallationFiles } from "./windows-installation-files";
import { windowsShimContent } from "./shim-wrapper-write";

/**
 * A Windows Desktop sidecar has no Node launch proof. The existing, installed
 * autostart set is a separate selection, local to this worker and to the whole
 * held-file callback. No dashboard path, submitted candidate or PATH lookup.
 */
export interface WindowsDesktopSelection {
  readonly launcher: string;
  readonly config: string;
  readonly node: string;
  readonly binding: string;
}
type FinishSelection = () => Promise<void>;
const held = new WeakMap<WindowsDesktopSelection, () => FinishSelection>();

/** Only the current callback can extend its exact handle set. No fresh path lookup
 * can replace it, and releasing waits for both final observations to pass. */
export function retainDesktopSelection(deps: CodexCliInstallProvenanceDeps): FinishSelection {
  const target = heldDesktopSelection(deps);
  if (!target) throw new Error("desktop_selection_expired");
  return held.get(target)!();
}

export function heldDesktopSelection(deps: CodexCliInstallProvenanceDeps): WindowsDesktopSelection | undefined {
  const target = deps.windowsDesktop;
  return target && held.has(target) && deps.configDir === target.config
    && deps.env?.PATH === win32.dirname(target.node) && deps.env.PATHEXT === ".EXE;.CMD"
    && !deps.env.CODEX_CLI_PATH && deps.arch === "x64" ? target : undefined;
}

export function desktopShimRecordMatches(bytes: Uint8Array, prefix: string): boolean {
  try {
    const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!record || record.platform !== "win32" || record.mode !== undefined || record.schema !== undefined
      || !Array.isArray(record.wrappers) || record.wrappers.length !== 3) return false;
    const expected = new Set(WINDOWS_NPM_LAUNCHERS.map(item => win32.join(prefix, item.relativePath)));
    for (const entry of record.wrappers) {
      if (!expected.delete(entry.wrapperPath) || entry.originalPath !== entry.wrapperPath
        || entry.backupPath !== backupName(entry.wrapperPath) || entry.preserveOnly !== undefined
        || entry.realPath !== undefined) return false;
    }
    return record.wrapperPath === record.wrappers[0].wrapperPath && record.originalPath === record.wrapperPath
      && record.backupPath === backupName(record.wrapperPath) && !record.preserveOnly && !record.realPath;
  } catch { return false; }
}

function backupName(path: string): string {
  return win32.join(win32.dirname(path), win32.basename(path).replace(/^codex/, "codex.opencodex-real"));
}

export async function withWindowsDesktopSelection<T>(
  run: (deps: CodexCliInstallProvenanceDeps) => Promise<T>,
): Promise<T | undefined> {
  if (process.platform !== "win32" || process.arch !== "x64"
    || process.env.CODEX_CLI_PATH || process.env.NODE_PATH
    || CODEX_CLI_VERSION_MANAGER_ROOT_ENV_SLOTS.some(name => process.env[name])) return;
  const { windowsDesktopNpmRoots } = await import("./windows-local-appdata");
  const roots = windowsDesktopNpmRoots();
  if (!roots) return;
  const { prefix, nodeDir } = roots;
  const config = getConfigDir();
  // The compiled parent checked isStandaloneBinary(). Worker modules themselves use
  // blob URLs, so resolving an entrypoint from this module would select a dev launcher.
  const runtime = { path: process.execPath, source: "standalone", overrideEnv: "OPENCODEX_BUN_PATH" } as const;
  const wrappers = WINDOWS_NPM_LAUNCHERS.map(file => win32.join(prefix, file.relativePath));
  const requests = [
    ...wrappers.map(path => ({ path, maxBytes: 32 * 1024 })),
    ...wrappers.map(path => ({ path: backupName(path), maxBytes: 4 * 1024, installationDigest: true })),
  ];
  const { withWindowsAutostartRecord } = await import("./cli-update-job-store-windows");
  // A deferred version check must be able to return its ambiguous result while
  // the original worker keeps the record, six launchers and selection pinned.
  const early = Promise.withResolvers<T>();
  const completion: Promise<T | undefined> = withWindowsAutostartRecord(config, async (record, binding) => {
    if (!desktopShimRecordMatches(record, prefix)) return;
    let started = false, result: T | undefined, failure: { cause: unknown } | undefined;
    const read = await inspectWindowsInstallationFiles(requests.map(r => ({ ...r, requireCanonicalPath: true })), async files => {
      for (const [i, wrapper] of wrappers.entries()) {
        const backup = files[i + 3]!, original = WINDOWS_NPM_LAUNCHERS[i]!;
        if (backup.digest !== original.digest || backup.identity.size !== original.size
          || !Buffer.from(files[i]!.bytes).equals(Buffer.from(windowsShimContent(wrapper, backupName(wrapper), runtime)))) return false;
      }
      const selection = Object.freeze({
        config, launcher: backupName(win32.join(prefix, "codex.cmd")), node: win32.join(nodeDir, "node.exe"),
        binding: createHash("sha256").update(binding).update(JSON.stringify(files.map(f => [f.path, f.identity, f.digest]))).digest("hex"),
      });
      if (started) throw new Error("desktop_selection_reentry");
      started = true;
      let release: PromiseWithResolvers<void> | undefined;
      held.set(selection, () => {
        if (release) throw new Error("desktop_selection_already_retained");
        const pin = release = Promise.withResolvers<void>();
        return async () => { pin.resolve(); await completion; };
      });
      try {
        result = await run({
          configDir: config, arch: "x64", selectionAttested: true, windowsDesktop: selection,
          env: { PATH: nodeDir, PATHEXT: ".EXE;.CMD" }, windowsStandaloneBinDir: null,
        });
        if (release) { early.resolve(result); await release.promise; }
      } catch (cause) { failure = { cause }; return false; }
      finally { held.delete(selection); }
      return true;
    });
    // A refused final observation may follow a completed installer. Never run a
    // second selection or report a successful job after a lost pin.
    if (failure) throw failure.cause;
    if (started && read.kind !== "observed") throw new Error("desktop_selection_changed");
    return result;
  });
  return Promise.race([completion, early.promise]);
}
