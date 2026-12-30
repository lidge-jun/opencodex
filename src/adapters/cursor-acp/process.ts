import {
  AcpCleanupError,
  AcpTreeCleanupError,
  AcpWorkspaceCleanupError,
  acpSpawnCreatedNoProcess,
  defaultAcpSpawn,
  type AcpChildProcess,
  type AcpReapOptions,
  type AcpSpawnFn,
  type AcpTurnWorkspace,
} from "../acp-core/process";
import { createAcpProcessFactory } from "../acp-core/process-factory";

const CURSOR_LABEL = "Cursor ACP";

export {
  AcpCleanupError as CursorAcpCleanupError,
  acpSpawnCreatedNoProcess as cursorSpawnCreatedNoProcess,
  defaultAcpSpawn as defaultCursorAcpSpawn,
};
export type { AcpChildProcess as CursorAcpChild, AcpSpawnFn as CursorAcpSpawn, AcpTurnWorkspace as CursorTurnWorkspace };

export class CursorAcpWorkspaceCleanupError extends AcpWorkspaceCleanupError {
  constructor() { super(CURSOR_LABEL); }
}

export class CursorAcpTreeCleanupError extends AcpTreeCleanupError {
  constructor(platform: NodeJS.Platform = process.platform) { super(CURSOR_LABEL, platform); }
}

export type CursorReapOptions = Omit<AcpReapOptions, "label">;

const processFactory = createAcpProcessFactory({
  label: CURSOR_LABEL,
  prefix: "ocx-cursor-acp-",
  setupLabel: "cursor-acp",
  createWorkspaceCleanupError: () => new CursorAcpWorkspaceCleanupError(),
  createTreeCleanupError: platform => new CursorAcpTreeCleanupError(platform),
});

export function createCursorTurnWorkspace(home: string, tempRoot?: string): Promise<AcpTurnWorkspace> {
  return processFactory.createWorkspace(home, tempRoot);
}

export function reapCursorProcessTree(child: AcpChildProcess, options: CursorReapOptions): Promise<void> {
  return processFactory.reap(child, options);
}
