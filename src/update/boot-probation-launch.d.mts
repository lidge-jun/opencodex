import type { ProbationNote } from "./boot-probation-probe.mjs";
import type { ProbationRequest } from "./boot-probation.mjs";

export declare const CONTROLLER_FILES: readonly string[];
export declare function stageProbationController(options: { home: string; attempt: string; sourceRoot?: string }): string;
export declare function keepNote(options: { home: string; attempt: string; note: ProbationNote }): void;
export declare function removeForgottenNotes(home: string, record: { attempt: string; startAttempts?: ReadonlyArray<{ id?: string }> }): void;
export declare function removeOlderCopies(home: string, attempt: string): void;
export interface LaunchedChild {
  pid?: number;
  unref(): void;
  once(event: string, listener: (value?: any) => void): unknown;
}
export declare function launchBootProbation(request: ProbationRequest, options?: {
  runtime?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  sourceRoot?: string;
  placement?: () => { inService: boolean; observed: boolean };
  findSystemdRun?: () => string | undefined | Promise<string | undefined>;
  spawnChild?: (command: string, args: string[], options: Record<string, unknown>) => LaunchedChild;
}): Promise<{ launched: true; pid: number; scoped: boolean } | { launched: false; reason: string; code?: string; message?: string }>;
