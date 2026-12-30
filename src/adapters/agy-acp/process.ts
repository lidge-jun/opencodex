/**
 * Process and workspace lifetime for one `agy acp` turn. Delegates private `0o700`/Windows-ACL
 * workspace isolation and POSIX PGID / Windows taskkill reaping to `acp-core/process.ts`.
 */
import {
  AcpCleanupError,
  AcpTreeCleanupError,
  AcpWorkspaceCleanupError,
  acpSpawnCreatedNoProcess,
  createPrivateTurnWorkspace,
  defaultAcpSpawn,
  reapAcpProcessTree,
  type AcpChildProcess,
  type AcpReapOptions,
  type AcpSpawnFn,
  type AcpTurnWorkspace,
} from "../acp-core/process";

const AGY_LABEL = "Antigravity ACP";

export {
  AcpCleanupError as AgyAcpCleanupError,
  acpSpawnCreatedNoProcess as agySpawnCreatedNoProcess,
  defaultAcpSpawn as defaultAgyAcpSpawn,
};
export type {
  AcpChildProcess as AgyAcpChild,
  AcpSpawnFn as AgyAcpSpawn,
  AcpTurnWorkspace as TurnWorkspace,
};

export class AgyAcpWorkspaceCleanupError extends AcpWorkspaceCleanupError {
  constructor() {
    super(AGY_LABEL);
  }
}

export class AgyAcpTreeCleanupError extends AcpTreeCleanupError {
  constructor(platformOrDetail: NodeJS.Platform | string = process.platform, platform?: NodeJS.Platform) {
    const resolved = (platform ?? platformOrDetail) as NodeJS.Platform;
    super(AGY_LABEL, resolved);
  }
}

export type ReapOptions = Omit<AcpReapOptions, "label">;

/** A fresh private workspace outside `home`; throws when the temp root resolves inside it. */
export function createTurnWorkspace(home: string, tempRoot?: string): Promise<AcpTurnWorkspace> {
  return createPrivateTurnWorkspace({
    home,
    prefix: "ocx-agy-acp-",
    label: AGY_LABEL,
    setupLabel: "agy acp",
    createWorkspaceCleanupError: () => new AgyAcpWorkspaceCleanupError(),
    ...(tempRoot !== undefined ? { tempRoot } : {}),
  });
}

/** Reject unless the owned process tree is confirmed gone within the deadline. */
export async function reapProcessTree(child: AcpChildProcess, options: ReapOptions): Promise<void> {
  try {
    await reapAcpProcessTree(child, { ...options, label: AGY_LABEL });
  } catch (error) {
    if (error instanceof AcpTreeCleanupError && !(error instanceof AgyAcpTreeCleanupError)) {
      throw new AgyAcpTreeCleanupError(error.platform);
    }
    throw error;
  }
}
