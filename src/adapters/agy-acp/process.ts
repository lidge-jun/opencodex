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

const AGY_LABEL = "Antigravity ACP";

export {
  AcpCleanupError as AgyAcpCleanupError,
  acpSpawnCreatedNoProcess as agySpawnCreatedNoProcess,
  defaultAcpSpawn as defaultAgyAcpSpawn,
};
export type { AcpChildProcess as AgyAcpChild, AcpSpawnFn as AgyAcpSpawn, AcpTurnWorkspace as TurnWorkspace };

export class AgyAcpWorkspaceCleanupError extends AcpWorkspaceCleanupError {
  constructor() { super(AGY_LABEL); }
}

export class AgyAcpTreeCleanupError extends AcpTreeCleanupError {
  constructor(platformOrDetail: NodeJS.Platform | string = process.platform, platform?: NodeJS.Platform) {
    super(AGY_LABEL, (platform ?? platformOrDetail) as NodeJS.Platform);
  }
}

export type ReapOptions = Omit<AcpReapOptions, "label">;

const processFactory = createAcpProcessFactory({
  label: AGY_LABEL,
  prefix: "ocx-agy-acp-",
  setupLabel: "agy acp",
  createWorkspaceCleanupError: () => new AgyAcpWorkspaceCleanupError(),
  createTreeCleanupError: platform => new AgyAcpTreeCleanupError(platform),
});

export function createTurnWorkspace(home: string, tempRoot?: string): Promise<AcpTurnWorkspace> {
  return processFactory.createWorkspace(home, tempRoot);
}

export function reapProcessTree(child: AcpChildProcess, options: ReapOptions): Promise<void> {
  return processFactory.reap(child, options);
}
