import type { ProbationRecord } from "./boot-probation.mjs";

export type ActivationRecord = {
  schema: 1;
  kind: "update" | "engine";
  manager?: "npm" | "pnpm" | "bun";
  attempt: string;
  revision: number;
  phase: string;
  from?: { root: string; version: string; identity: string };
  to: { root: string; version?: string; identity?: string };
  snapshot?: string;
  rollbackPrepared?: number;
  legacyFirstUpdate?: boolean;
  owner?: { pid: number; startId: string | null; ownerScope?: unknown; epoch: number };
  startFailures?: number;
  service?: { readyBefore?: boolean };
  probation?: ProbationRecord;
};
export declare function activationHome(home: string): string;
export declare function readActivationJournal(options: { home: string; scopeRoot?: string; kind?: "update" | "engine" }):
  | { status: "known"; value: ActivationRecord; raw: Uint8Array }
  | { status: "absent" | "unknown" | "malformed" | "unreadable" | "out_of_scope" };
/** The exclusive lock for one change. Throws EJOURNALBUSY while another live process holds it. */
export declare function acquireActivationLock(options: { home: string }): { release(): void };
export declare function transitionActivationJournal(options: {
  home: string; scopeRoot: string; lock: { release(): void }; expectedAttempt: string; expectedRevision: number; patch: Record<string, unknown>;
}): ActivationRecord;
