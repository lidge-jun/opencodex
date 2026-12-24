/** Messages between the indexer and its rebuild worker (#6990). Types only. */

import type { UsageLogRevision } from "../../usage/log";

export type RebuildWorkerRequest = {
  type: "build";
  indexPath: string;
  buildPath: string;
  reason: string;
  revision: UsageLogRevision;
} | {
  type: "append";
  indexPath: string;
  fromOffset: number;
  revision: UsageLogRevision;
} | { type: "check"; indexPath: string };

export type RebuildWorkerReply =
  | { type: "built"; rows: number }
  | { type: "checked"; healthy: boolean }
  | { type: "error"; name: string; message: string };

/** Sent while a build or append runs; it never settles the request. */
export interface RebuildWorkerProgress {
  type: "progress";
  bytesRead: number;
  bytesTotal: number;
}
