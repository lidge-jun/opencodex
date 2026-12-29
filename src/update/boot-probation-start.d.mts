import type { acquireActivationLock, ActivationRecord } from "./activation-journal.mjs";
import type { launchBootProbation } from "./boot-probation-launch.mjs";
import type { ProbationExit, ProbationRecord, ProbationRequest } from "./boot-probation.mjs";
import type { ProbationNotes, ProbationPresence, ProbationSample } from "./boot-probation-probe.mjs";
import type { ProcessHolderIo } from "../lib/process-holder.mjs";

type LaunchOptions = NonNullable<Parameters<typeof launchBootProbation>[1]>;
type WatchOptions = LaunchOptions & { launch?: typeof launchBootProbation };

export declare const OPEN_PHASES: ReadonlySet<string>;
export declare const JUDGED_PHASES: ReadonlySet<string>;
export declare function judgeableBuild(packageDir: string, version: string | undefined): string | undefined;
export declare function homeFacts(home: string): Pick<ProbationRecord, "homeId" | "manifestBefore">;
export declare function observeBeforeUpdate(home: string, io?: {
  presence?: (home: string) => ProbationPresence;
  sample?: (home: string, presence: ProbationPresence) => Promise<ProbationSample>;
}): Promise<{ probation?: ProbationRecord; service?: { readyBefore: boolean } }>;
export declare function isWatched(record: ActivationRecord, holder?: ProcessHolderIo): boolean;
export declare function probationRequest(home: string, record: ActivationRecord, startExpected?: boolean): ProbationRequest;
export declare function completeFacts(options: { home: string; packageDir: string; record: ActivationRecord }): ActivationRecord | undefined;
export declare function watchActivation(options: { home: string; record: ActivationRecord; startExpected?: boolean } & WatchOptions): Promise<boolean>;
export declare function watchFromLauncher(options: Parameters<typeof watchActivation>[0]): Promise<boolean>;
export declare function watchUpdate(home: string, activation: { record: ActivationRecord }, options?: WatchOptions): Promise<boolean>;
export declare function startsAgain(record: ActivationRecord, start: ActivationStart, notes: ProbationNotes): { startAttempts: ActivationStart[]; probation?: ProbationRecord };
type ActivationStart = NonNullable<ActivationRecord["startAttempts"]>[number];
export declare function exitKind(exit: { code: number | null; signal: string | null; requested?: boolean; platform?: NodeJS.Platform }): ProbationExit["kind"];
export declare function proxyExitRecorder(options: { home: string; packageDir: string; pid: number; waitMs?: number; acquire?: typeof acquireActivationLock }): ((code: number | null, signal: string | null, requested?: boolean) => void) | undefined;
