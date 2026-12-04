import type { RuntimeOwnerScope } from "../config/process-state";

export interface ProcessHolderIo {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: number) => unknown;
  ownScope?: RuntimeOwnerScope;
  readProcFile?: (path: string) => string | undefined;
  readDarwinStart?: (pid: number) => string | undefined;
  readWindowsCreationMs?: (pid: number) => number | null;
  readWindowsTicks?: (pid: number) => bigint | undefined;
}

export interface RecordedHolder {
  pid: unknown;
  startTime?: unknown;
  ownerScope?: unknown;
}

export type HolderObservation = "alive" | "gone" | "unknown";

export declare const INIT_PID_NAMESPACE_SCOPE: string;
export interface NativeIdentityReaders {
  readDarwinStart?: (pid: number) => string | undefined;
  windowsNative?: () => { sameUserIdentity(pid: number): { ticks: bigint } | null | undefined; creationTime(pid: number): number | null } | null | undefined;
}
export declare function registerNativeIdentityReaders(readers: NativeIdentityReaders): () => void;
export declare const UNPROVABLE_OWNER_SCOPE: Readonly<{ unprovable: true }>;
export declare function rootOverlayUpperdirFromMountinfo(mountinfo: string): string | undefined;
export declare function computeOwnerScope(): RuntimeOwnerScope;
export declare function ownerScope(): RuntimeOwnerScope;
export declare function samePidSpace(recorded: unknown, own: RuntimeOwnerScope): boolean;
export declare function provableOwnerScope(own?: RuntimeOwnerScope, platform?: NodeJS.Platform): RuntimeOwnerScope | undefined;
export declare function startIdentityOf(pid: number, io?: ProcessHolderIo): string | undefined;
export declare function selfStartIdentity(io?: ProcessHolderIo): string | undefined;
export declare function selfHolderIdentity(io?: ProcessHolderIo): { startTime?: string; ownerScope: RuntimeOwnerScope | Readonly<{ unprovable: true }> };
export declare function startIdentityDiffers(pid: number, recordedStart: unknown, io?: ProcessHolderIo): boolean;
export declare function observeRecordedHolder(holder: RecordedHolder, io?: ProcessHolderIo): HolderObservation;
export declare function holderPidMayBeAlive(pid: number, io?: Pick<ProcessHolderIo, "kill">): boolean;
