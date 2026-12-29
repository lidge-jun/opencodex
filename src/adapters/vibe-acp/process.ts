/**
 * Private workspace and process tree for one `vibe-acp` turn.
 *
 * Delegates workspace isolation, process-tree reaping, and exit-time orphan cleanup to the shared
 * `src/adapters/acp-core/process.ts` runtime, eliminating the legacy `agy-acp/process` coupling.
 * Built-in tool, approval, connector, and MCP server lockdown is enforced through
 * `VIBE_ACP_LOCKDOWN_ENV` in `env.ts` (Vibe treats fresh temp workspaces as untrusted and ignores
 * workspace `.vibe/config.toml`).
 */
import {
  AcpCleanupError,
  acpSpawnCreatedNoProcess,
  createAcpProcessRegistry,
  createPrivateTurnWorkspace,
  defaultAcpSpawn,
  reapAcpProcessTree,
  trackAcpChild,
  type AcpChildProcess,
  type AcpSpawnFn,
  type AcpTurnWorkspace,
} from "../acp-core/process";

export {
  AcpCleanupError as VibeAcpCleanupError,
  acpSpawnCreatedNoProcess as vibeSpawnCreatedNoProcess,
  defaultAcpSpawn as defaultVibeAcpSpawn,
  trackAcpChild as trackVibeAcpChild,
};
export type {
  AcpChildProcess as VibeAcpChild,
  AcpSpawnFn as VibeAcpSpawn,
  AcpTurnWorkspace as VibeTurnWorkspace,
};

const VIBE_LABEL = "Mistral Vibe (ACP)";

export const vibeProcessRegistry = createAcpProcessRegistry();

let exitHookInstalled = false;

export function ensureVibeExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    vibeProcessRegistry.killAll();
  });
}

export function createVibeTurnWorkspace(home: string, tempRoot?: string): Promise<AcpTurnWorkspace> {
  return createPrivateTurnWorkspace({
    home,
    prefix: "ocx-vibe-acp-",
    label: VIBE_LABEL,
    ...(tempRoot !== undefined ? { tempRoot } : {}),
  });
}

/** Reap the owned tree; a failure is reported with Vibe's own wording. */
export async function reapVibeProcessTree(
  child: AcpChildProcess,
  graceMs: number,
  reapTimeoutMs: number,
): Promise<void> {
  try {
    await reapAcpProcessTree(child, {
      label: VIBE_LABEL,
      graceMs,
      reapTimeoutMs,
      warnTreeFailure: () => {},
    });
  } catch {
    throw new AcpCleanupError("Mistral Vibe (ACP) could not confirm process tree cleanup.");
  }
}
