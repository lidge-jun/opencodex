/**
 * The runtime record a Link sync reads, and the refusal it raises. A leaf module: the stale-fence
 * verdict in ./sync-runtime reads teardown evidence through ./stop-native-handoff, which itself
 * needs this reader, so both import it from here rather than from each other.
 */
import { lstatSync } from "node:fs";
import { getRuntimePortPath, isValidRuntimePortState, type RuntimePortState } from "../config/process-state";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";

export class ClientSyncRuntimeError extends Error {
  constructor(readonly code: "client_runtime_stopping" | "client_runtime_changed" | "client_runtime_unverified") {
    super(`${code}: retry sync after the Child has started; ocx start/stop can reconcile a stale runtime record`);
  }
}

export function readSyncRuntime(): RuntimePortState | null {
  const path = getRuntimePortPath();
  try { lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ClientSyncRuntimeError("client_runtime_unverified");
  }
  try {
    const value: unknown = JSON.parse(readBoundedRegularFileSync(path, 16 * 1024).toString("utf8"));
    if (!isValidRuntimePortState(value)) throw new Error("invalid runtime record");
    return value;
  } catch { throw new ClientSyncRuntimeError("client_runtime_unverified"); }
}
