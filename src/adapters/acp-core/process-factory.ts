import {
  AcpTreeCleanupError,
  createPrivateTurnWorkspace,
  reapAcpProcessTree,
  type AcpChildProcess,
  type AcpReapOptions,
  type AcpTurnWorkspace,
} from "./process";

interface AcpProcessFactoryOptions {
  label: string;
  prefix: string;
  setupLabel: string;
  createWorkspaceCleanupError: () => Error;
  createTreeCleanupError: (platform: NodeJS.Platform) => Error;
}

export function createAcpProcessFactory(options: AcpProcessFactoryOptions): {
  createWorkspace(home: string, tempRoot?: string): Promise<AcpTurnWorkspace>;
  reap(child: AcpChildProcess, reapOptions: Omit<AcpReapOptions, "label">): Promise<void>;
} {
  return {
    createWorkspace(home, tempRoot) {
      return createPrivateTurnWorkspace({
        home,
        prefix: options.prefix,
        label: options.label,
        setupLabel: options.setupLabel,
        createWorkspaceCleanupError: options.createWorkspaceCleanupError,
        ...(tempRoot !== undefined ? { tempRoot } : {}),
      });
    },
    async reap(child, reapOptions) {
      try {
        await reapAcpProcessTree(child, { ...reapOptions, label: options.label });
      } catch (error) {
        if (error instanceof AcpTreeCleanupError) throw options.createTreeCleanupError(error.platform);
        throw error;
      }
    },
  };
}
