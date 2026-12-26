import { autoRestoreCodexShim, autoRestoreCodexShimAsync, diagnoseCodexShim, type CodexShimAutoRestoreResult } from "../codex/shim";
import { codexShimAutoRestoreEnabled, readConfigDiagnostics } from "../config";
import { skipsCodexShimAutoRestore } from "./preflight-exemptions";

// Re-exported for existing importers; the list itself lives in a leaf module so a caller that
// only needs it (the config-root startup wait) does not link the shim repair machinery.
export { skipsCodexShimAutoRestore };

export interface CodexShimAutoRestoreCliDeps {
  env: NodeJS.ProcessEnv;
  warn: (message: string) => void;
  restore: typeof autoRestoreCodexShim;
  readConfig: typeof readConfigDiagnostics;
  /** The `ocx codex-shim status` health verdict, read only for a legacy Unix shim. */
  diagnose?: () => Pick<ReturnType<typeof diagnoseCodexShim>, "healthy">;
}

const DEFAULT_DEPS: CodexShimAutoRestoreCliDeps = {
  env: process.env,
  warn: message => console.warn(message),
  restore: autoRestoreCodexShim,
  readConfig: readConfigDiagnostics,
  diagnose: diagnoseCodexShim,
};

/**
 * Whether an auto-restore result is worth a warning before the command runs. A legacy Unix shim that
 * still works needs no repair, and `ocx codex-shim status` already carries its migration advice, so it
 * is announced only once its own health check fails (or cannot be read).
 */
function warnsBeforeCommand(result: CodexShimAutoRestoreResult, diagnose: CodexShimAutoRestoreCliDeps["diagnose"]): result is Extract<CodexShimAutoRestoreResult, { message?: string }> & { message: string } {
  if ((result.status !== "deferred" && result.status !== "ineligible") || !result.message) return false;
  if (!result.legacy || !diagnose) return true;
  try { return !diagnose().healthy; } catch { return true; }
}

export function maybeAutoRestoreCodexShim(
  command: string | undefined,
  args: string[],
  deps: CodexShimAutoRestoreCliDeps = DEFAULT_DEPS,
): void {
  if (skipsCodexShimAutoRestore(command, args)) return;
  runCodexShimAutoRestore(deps);
}

/** The repair itself, without the command gate: for a caller that deferred it past its own check. */
export function runCodexShimAutoRestore(deps: CodexShimAutoRestoreCliDeps = DEFAULT_DEPS): void {
  try {
    const result = deps.restore({
      enabled: () => codexShimAutoRestoreEnabled(deps.readConfig().config, deps.env),
      env: deps.env,
    });
    if (result.status === "restored") {
      deps.warn(`⚠️  ${result.message} (automatic repair after Codex update)`);
    } else if (warnsBeforeCommand(result, deps.diagnose)) {
      deps.warn(`⚠️  ${result.message}`);
    }
  } catch (error) {
    deps.warn(
      `⚠️  Codex shim auto-restore failed; continuing without it: ${
        error instanceof Error ? error.message : String(error)
      }. Run 'ocx codex-shim install' after the Codex update finishes.`,
    );
  }
}

export async function maybeAutoRestoreCodexShimAsync(command: string | undefined, args: string[]): Promise<void> {
  if (!skipsCodexShimAutoRestore(command, args)) await runCodexShimAutoRestoreAsync();
}

export async function runCodexShimAutoRestoreAsync(): Promise<void> {
  try {
    const result = await autoRestoreCodexShimAsync({
      enabled: () => codexShimAutoRestoreEnabled(DEFAULT_DEPS.readConfig().config, DEFAULT_DEPS.env),
      env: DEFAULT_DEPS.env,
    });
    if (result.status === "restored") DEFAULT_DEPS.warn(`⚠️  ${result.message} (automatic repair after Codex update)`);
    else if (warnsBeforeCommand(result, DEFAULT_DEPS.diagnose)) DEFAULT_DEPS.warn(`⚠️  ${result.message}`);
  } catch (error) {
    DEFAULT_DEPS.warn(`⚠️  Codex shim auto-restore failed; continuing without it: ${error instanceof Error ? error.message : String(error)}. Run 'ocx codex-shim install' after the Codex update finishes.`);
  }
}
