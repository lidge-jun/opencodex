import type { ProcessHolderIo } from "../lib/process-holder.mjs";
import type { ProbationExit, ProbationRecord } from "./boot-probation.mjs";

export interface ProbationAnswer { status: number; headers: Record<string, unknown>; body: any }
export interface ProbationPresence {
  kind: "absent" | "unreadable" | "gone" | "running";
  pid?: number;
  startId?: string | null;
  identityMatches?: boolean;
  /** The system names the process with this PID as the one that wrote the record. Not readable everywhere. */
  identityProven?: boolean;
  port?: number;
  hostname?: string;
  secret?: string;
}
export interface ProbationSample {
  presence: ProbationPresence;
  /** False when the recorded host is no address of this machine, and nothing was asked. */
  local: boolean;
  attested: boolean;
  /** The controller can read the admin token that the proxy says it uses. */
  hasToken: boolean;
  health: ProbationAnswer | null;
  management: ProbationAnswer | null;
  selfCheck: ProbationAnswer | null;
  ready: ProbationAnswer | null;
}
/** An equal PID with a creation identity that is not known to differ. */
export declare function sameProcess(left: { pid?: number; startId?: string | null } | null | undefined, right: { pid?: number; startId?: string | null } | null | undefined): boolean;
/** One proxy that a launcher spawned, and how it ended. */
export type ProbationNote = NonNullable<ProbationRecord["spawned"]> & { exit?: { kind: ProbationExit["kind"] | "refused"; at: string } };
export type ProbationNotes = readonly ProbationNote[];
export declare function notePath(home: string, attempt: string, id: string): string;
export declare function readNotes(home: string, attempt: string): ProbationNote[];
export declare function settleNotes(record: { startAttempts?: ReadonlyArray<{ id?: string }>; probation?: ProbationRecord }, notes: ProbationNotes): { probation: ProbationRecord } | undefined;
export declare function lastStartId(record: { startAttempts?: ReadonlyArray<{ id?: string }> }): string | null;
export declare function readSmallFile(path: string, limit?: number): string | undefined;
export declare function readPresence(home: string, io?: { holder?: ProcessHolderIo; readFile?: (path: string) => string | undefined }): ProbationPresence;
export declare function sampleProxy(home: string, presence: ProbationPresence, io?: {
  env?: Record<string, string | undefined>;
  /** Stands in for the name service in tests. */
  resolveName?: (host: string) => Promise<Array<{ address: string; family: number }>>;
}): Promise<ProbationSample>;
