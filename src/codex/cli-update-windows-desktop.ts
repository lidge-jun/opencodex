import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { getConfigDir } from "../config/paths";
import { CODEX_CLI_VERSION_MANAGER_ROOT_ENV_SLOTS } from "../update/codex-cli-update-launch-policy.mjs";
import type { CodexCliInstallProvenanceDeps } from "./cli-install-provenance";
import { WINDOWS_NPM_LAUNCHERS, desktopShimRecordMatches, desktopBackupName } from "./cli-update-windows-layout";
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
    ...wrappers.map(path => ({ path: desktopBackupName(path), maxBytes: 4 * 1024, installationDigest: true })),
  ];
  const { withWindowsAutostartRecord } = await import("./cli-update-job-store-windows");
  // A deferred version check must be able to return its ambiguous result while
  // the original worker keeps the record, six launchers and selection pinned.
  const early = Promise.withResolvers<T>();
  let current: WindowsDesktopSelection | undefined;
  let resume: PromiseWithResolvers<void> | undefined;
  let attempt: PromiseWithResolvers<void> | undefined;
  function waitForExplicitRetry(error: unknown) {
    if (!attempt) throw error;
    resume = Promise.withResolvers<void>();
    attempt.reject(error);
    attempt = undefined;
    return resume.promise;
  }
  const completion: Promise<T | undefined> = withWindowsAutostartRecord<T | undefined>(config, async (record, binding, files) => {
    if (!desktopShimRecordMatches(record, prefix)) return;
    for (const [i, wrapper] of wrappers.entries()) {
      const backup = files[i + 3]!, original = WINDOWS_NPM_LAUNCHERS[i]!;
      if (backup.digest !== original.digest || backup.identity.size !== original.size
        || !Buffer.from(files[i]!.bytes).equals(Buffer.from(windowsShimContent(wrapper, desktopBackupName(wrapper), runtime)))) return;
    }
    const selection = Object.freeze({
      config, launcher: desktopBackupName(win32.join(prefix, "codex.cmd")), node: win32.join(nodeDir, "node.exe"),
      binding: createHash("sha256").update(binding).update(JSON.stringify(files.map(f => [f.path, f.identity, f.digest]))).digest("hex"),
    });
    current = selection;
    held.set(selection, () => {
      if (resume) throw new Error("desktop_selection_already_retained");
      resume = Promise.withResolvers<void>();
      return () => {
        if (!attempt) {
          attempt = Promise.withResolvers<void>();
          resume!.resolve();
        }
        return attempt.promise;
      };
    });
    const result = await run({
      configDir: config, arch: "x64", selectionAttested: true, windowsDesktop: selection,
      env: { PATH: nodeDir, PATHEXT: ".EXE;.CMD" }, windowsStandaloneBinDir: null,
    });
    if (resume) { early.resolve(result); await resume.promise; }
    return result;
  }, requests.map(r => ({ ...r, requireCanonicalPath: true })), waitForExplicitRetry).finally(() => {
    if (current) held.delete(current);
  });
  // A retained attempt completes only after the final record and launcher checks and pin closure.
  void completion.then(() => attempt?.resolve(), error => attempt?.reject(error));
  return Promise.race([completion, early.promise]);
}
