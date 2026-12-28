export interface InstallIdentity { root: string; version?: string; identity?: string }
export declare function observedInstallIdentity(packageDir: string): InstallIdentity;
export declare function externalInstallDecision(observed: InstallIdentity | undefined, expected: InstallIdentity | undefined): { cancelled: boolean; reason: string };
