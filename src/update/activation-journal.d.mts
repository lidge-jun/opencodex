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
};
export declare function activationHome(home: string): string;
export declare function readActivationJournal(options: { home: string; scopeRoot?: string; kind?: "update" | "engine" }):
  | { status: "known"; value: ActivationRecord; raw: Uint8Array }
  | { status: "absent" | "unknown" | "malformed" | "unreadable" | "out_of_scope" };
