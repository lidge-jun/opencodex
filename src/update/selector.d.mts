export interface SelectorIo {
  rename(from: string, to: string): void;
  write(fd: number, text: string): void;
  fsync(fd: number): void;
  now(): number;
  uptime(): number;
  /** Names the present boot of the machine, for the uptimes above. */
  boot(): string;
  /** Waits between two looks at a running state restore. */
  pause(ms: number): void;
  kill(pid: number, signal: 0): void;
  /** The exact creation identity of a process, or undefined where it cannot be read. */
  startIdentity(pid: number): string | undefined;
}
export type SelectorRollbackReason =
  | "state-restore-interrupted" | "rollback-unfinished" | "new-version-incomplete" | "start-failures";
/**
 * The part of a rollback the selector cannot do itself. ok: true promises that the service manager is stopped or
 * is the caller, the new version and its listener are gone, credentials are drained, state is restored, and the
 * ownership mutation lease is held until release(). Folders move only between the two. A second call for the same
 * attempt has to work: a run can be killed, and on macOS a run under Node hands over to Bun after the first call.
 */
export type PrepareRollback = (request: {
  home: string;
  journal: Record<string, unknown>;
  reason: SelectorRollbackReason;
  snapshotDir: string | null;
}) => { ok: boolean; release?: () => void | Promise<void> } | Promise<{ ok: boolean; release?: () => void | Promise<void> }>;
export interface SelectorOptions {
  home: string;
  root?: string;
  mode?: "start" | "repair";
  startId?: string;
  /** The ocx that the launch line runs, if it runs one. */
  launcher?: string;
  /** The port that the launch line passes on. */
  port?: number;
  actOnStartFailures?: boolean;
  prepareRollback?: PrepareRollback;
  budgetMs?: number;
  io?: Partial<SelectorIo>;
  /** Called at once when the run sees that nothing may start for now: an unfinished state restore or a standing proof. */
  onHold?: () => void;
  /** What runs the selector, for tests. */
  host?: SelectorHost;
}
export interface SelectorHost { platform?: string; underBun?: boolean }
export interface SelectorResult {
  code: 0 | 75;
  outcome: string;
  message?: string;
  error?: unknown;
  installation?: string;
}
export interface SelectorRuntime { kind: "bun" | "previous-bun" | "node"; path: string }
export interface SelectorInvocation {
  home: string;
  root: string;
  nodePath?: string;
  installedBun?: string;
  port?: number;
  actOnStartFailures?: boolean;
}
export const SELECTOR_EXIT: Readonly<{ proceed: 0; safeMode: 75 }>;
export const SELECTOR_TIMEOUT_MS: number;
export const START_FAILURE_LIMIT: number;
export const START_WINDOW_SECONDS: number;
export function runSelector(options: SelectorOptions): Promise<SelectorResult>;
export function settleStartAttempts(options: {
  home: string; root: string; outcome: "clean" | "stable"; startId?: string; io?: Partial<SelectorIo>;
}): boolean;
export function selectorOwnerScope(): Record<string, string | true>;
/** Ports with a TCP listener on any address, from /proc/net/tcp or netstat. Null for a text that is no such list. */
export function listeningPorts(text: string, platform: "linux" | "win32"): Set<number> | null;
export function installTreeFailures(root: string, version: string): string[];
export function selectorRuntimeCandidates(options: {
  root: string; previousNames?: readonly string[]; installedBun?: string; nodePath?: string;
}): SelectorRuntime[];
export function selectSelectorRuntime(options: { root: string; installedBun?: string; nodePath?: string }): SelectorRuntime | null;
export function posixSelectorInvocation(options: SelectorInvocation & { existing: string; log?: string; launcher?: string }): string;
export function windowsSelectorLines(options: SelectorInvocation & {
  logVariable?: string; loopLabel?: string; stoppedLabel?: string; escape?: (path: string) => string;
}): { before: string[]; routines: string[] };
export function parseSelectorArguments(argv: readonly string[], entry: string): {
  worker: boolean; mode: "start" | "repair"; home: string; root: string | undefined; launcher: string | undefined; port: number | undefined; actOnStartFailures: boolean; budgetMs: number | undefined;
} | null;
export function selectorTimeout(value: string | undefined): number;
export function bunRetryBudget(result: SelectorResult, remainingMs: number, host?: SelectorHost): number;
export function superviseSelector(options: {
  entry: string; args: readonly string[]; timeoutMs?: number; execPath?: string;
}): Promise<number | null>;
