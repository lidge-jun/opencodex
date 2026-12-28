/**
 * What happens when a part of the dashboard is no longer on the server.
 *
 * An update replaces the hashed files under /assets, so a page opened before it cannot load the
 * parts it has not needed yet. Loading the page again fixes that. It happens by itself at most once
 * per server build, and never while the page may hold unsaved input. After that the user decides.
 */
import { runtimeBuildKey } from "../../../src/protocols/runtime-capabilities";
import { isConnectedRuntime } from "../api-targets";
import { withFetchDeadline } from "../bounded-fetch";
import { readServerRuntime, type BuildIdentity } from "../server-build";
import { hasUnsavedInput } from "../unsaved-input";

export type ChunkFailureReason = "unsaved-input" | "already-refreshed" | "server-unknown" | "no-storage";

export class ChunkLoadError extends Error {
  readonly reason: ChunkFailureReason;
  constructor(reason: ChunkFailureReason, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ChunkLoadError";
    this.reason = reason;
  }
}

/** Marks are never removed: a tab that meets the same build again has already had its refresh. */
const MARK_PREFIX = "ocx.chunk-refresh:";
const CHECK_TIMEOUT_MS = 5_000;
/** A page that is still here this long after a reload was asked for is not going to reload. */
const RELOAD_GRACE_MS = 10_000;
/** Chrome, Firefox, Safari, and Vite's stylesheet preload. Other errors come from the module's own code. */
const LOAD_FAILURE = /dynamically imported module|importing a module script failed|unable to preload css/i;

export interface ChunkRecoveryDeps {
  readBuild: () => Promise<BuildIdentity | null>;
  reload: () => void;
  reloadGraceMs: number;
}

const browserDeps: ChunkRecoveryDeps = {
  // The files come from the page's own origin, whatever server the dashboard manages.
  readBuild: () => withFetchDeadline(CHECK_TIMEOUT_MS, undefined, signal =>
    readServerRuntime("", isConnectedRuntime() ? "health" : "management", signal)),
  reload: () => window.location.reload(),
  reloadGraceMs: RELOAD_GRACE_MS,
};

let deps: ChunkRecoveryDeps | null = null;
let decision: Promise<ChunkFailureReason> | null = null;
let partMissing = false;
const listeners = new Set<() => void>();

export function installChunkRecovery(overrides: Partial<ChunkRecoveryDeps> = {}): void {
  deps = { ...browserDeps, ...overrides };
}

/** Resolves with the reason the page was not reloaded. While a reload is under way it stays pending. */
async function refreshOnce(active: ChunkRecoveryDeps): Promise<ChunkFailureReason> {
  if (hasUnsavedInput()) return "unsaved-input";
  const build = await active.readBuild().catch(() => null);
  if (!build || build.version === null) return "server-unknown";
  // The user may have started typing while the server answered.
  if (hasUnsavedInput()) return "unsaved-input";
  const mark = MARK_PREFIX + runtimeBuildKey(build);
  try {
    if (sessionStorage.getItem(mark) !== null) return "already-refreshed";
    sessionStorage.setItem(mark, "1");
    if (sessionStorage.getItem(mark) !== "1") return "no-storage";
  } catch {
    return "no-storage";
  }
  active.reload();
  await new Promise(resolve => setTimeout(resolve, active.reloadGraceMs));
  return "already-refreshed";
}

/**
 * Run a dynamic import. "page" failures are shown in place by ErrorBoundary; "part" failures keep
 * their own fallback (English text, no animation) and are reported by the shell's banner.
 */
export async function loadChunk<T>(load: () => Promise<T>, kind: "page" | "part"): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (!deps || !(error instanceof Error) || !LOAD_FAILURE.test(error.message)) throw error;
    decision ??= refreshOnce(deps).finally(() => { decision = null; });
    const reason = await decision;
    if (kind === "part" && !partMissing) {
      partMissing = true;
      for (const listener of listeners) listener();
    }
    throw new ChunkLoadError(reason, error);
  }
}

export function isDashboardPartMissing(): boolean {
  return partMissing;
}

export function subscribeDashboardParts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function resetChunkRecoveryForTests(): void {
  deps = null;
  decision = null;
  partMissing = false;
  listeners.clear();
}
