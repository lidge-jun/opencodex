/**
 * Process and private-workspace lifetime for `cursor-agent acp` turns and probes. Delegates
 * private workspace isolation and POSIX PGID / Windows taskkill reaping to `acp-core/process.ts`.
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

const CURSOR_LABEL = "Cursor ACP";

export {
  AcpCleanupError as CursorAcpCleanupError,
  acpSpawnCreatedNoProcess as cursorSpawnCreatedNoProcess,
  defaultAcpSpawn as defaultCursorAcpSpawn,
};
export type {
  AcpChildProcess as CursorAcpChild,
  AcpSpawnFn as CursorAcpSpawn,
  AcpTurnWorkspace as CursorTurnWorkspace,
};

export class CursorAcpWorkspaceCleanupError extends AcpWorkspaceCleanupError {
  constructor() {
    super(CURSOR_LABEL);
  }
}

export class CursorAcpTreeCleanupError extends AcpTreeCleanupError {
  constructor(platform: NodeJS.Platform = process.platform) {
    super(CURSOR_LABEL, platform);
  }
}

export type CursorReapOptions = Omit<AcpReapOptions, "label">;

/** Create a fresh private workspace outside `home`; throws if the temp root resolves inside it. */
export function createCursorTurnWorkspace(home: string, tempRoot?: string): Promise<AcpTurnWorkspace> {
  return createPrivateTurnWorkspace({
    home,
    prefix: "ocx-cursor-acp-",
    label: CURSOR_LABEL,
    setupLabel: "cursor-acp",
    createWorkspaceCleanupError: () => new CursorAcpWorkspaceCleanupError(),
    ...(tempRoot !== undefined ? { tempRoot } : {}),
  });
}

/** Terminate and confirm reaping of the child process tree (POSIX PGID / Windows taskkill). */
export async function reapCursorProcessTree(child: AcpChildProcess, options: CursorReapOptions): Promise<void> {
  try {
    await reapAcpProcessTree(child, { ...options, label: CURSOR_LABEL });
  } catch (error) {
    if (error instanceof AcpTreeCleanupError && !(error instanceof CursorAcpTreeCleanupError)) {
      throw new CursorAcpTreeCleanupError(error.platform);
    }
    throw error;
  }
}
