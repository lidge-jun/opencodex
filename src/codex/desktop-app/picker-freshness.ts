import { statSync } from "node:fs";
import { readCodexCatalogBinding } from "../paths";
import { readProcessStartMsBatch } from "../app-server-processes";
import { listCodexDesktopShellPids, type DesktopAppRestartIo } from "../desktop-app-restart";
import { isTestHomeGuardArmed } from "../../lib/test-home-guard";
import type { CodexDesktopPickerState } from "../../lib/codex-restart-contract";

export type DesktopPickerState = CodexDesktopPickerState;

/**
 * Pure decision. `shellStartsMs === null` means the shells could not be listed; a null
 * entry means one shell's start time was unreadable.
 *
 * A shell no newer than the catalog is definitely stale. A newer shell is `unknown`, not
 * current, because timestamps carry no evidence of which catalog binding it loaded.
 */
export function classifyDesktopPicker(
  shellStartsMs: readonly (number | null)[] | null,
  catalogMtimeMs: number | null,
): DesktopPickerState {
  if (shellStartsMs === null) return "unknown";
  if (shellStartsMs.length === 0) return "not_running";
  if (catalogMtimeMs === null) return "unknown";
  if (shellStartsMs.some(start => start !== null && start <= catalogMtimeMs)) return "stale";
  if (shellStartsMs.some(start => start === null)) return "unknown";
  return "unknown";
}

export interface DesktopPickerIo extends DesktopAppRestartIo {
  readStartMs?: (pids: readonly number[]) => Map<number, number | null>;
  /** The catalog `config.toml` binds, or null when it binds none or cannot be read. */
  catalogBinding?: () => string | null;
  catalogMtimeMs?: (path: string) => number | null;
}

export { readCodexCatalogBinding };

function defaultCatalogMtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

export function readCodexDesktopPickerState(io: DesktopPickerIo = {}): DesktopPickerState {
  // An armed test process without an injected executor answers `unknown`, which keeps the
  // caller on the desktop-restart seam the test injected. Reading is harmless, but whether
  // the developer's own Codex is open must not decide which branch a test takes.
  if (!io.execFile && isTestHomeGuardArmed()) return "unknown";
  const platform = io.platform ?? process.platform;
  const pids = listCodexDesktopShellPids(io);
  if (pids === null || pids.length === 0) return classifyDesktopPicker(pids, null);
  const starts = (io.readStartMs ?? (list => readProcessStartMsBatch(list, platform)))(pids);
  const binding = (io.catalogBinding ?? readCodexCatalogBinding)();
  return classifyDesktopPicker(
    pids.map(pid => starts.get(pid) ?? null),
    binding === null ? null : (io.catalogMtimeMs ?? defaultCatalogMtimeMs)(binding),
  );
}
