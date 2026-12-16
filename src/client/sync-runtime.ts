/** Cross-process admission for Link sync while its local runtime shuts down. */
import { lstatSync } from "node:fs";
import { ConfigMutationLockError, withConfigMutationLockSync } from "../config";
import { getRuntimePortPath, isValidRuntimePortState, writeRuntimePort, runtimeOwnerScope, sameRuntimePidSpace, INIT_PID_NAMESPACE_SCOPE, type RuntimeOwnerScope, type ClientStopOwner, type RuntimePortState } from "../config/process-state";
import { observeClientStopOwner, readClientStopProcessStart, validCreationIdentity, type ClientStopOwnerStatus } from "./stop-teardown-owner";
import { readLinkNativeTeardownEvidence } from "./stop-native-handoff";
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

export function isPublishedRuntimeStopping(
  expected: Required<Pick<RuntimePortState, "pid" | "port" | "attestationSecret" | "servingGeneration">>,
): boolean {
  const current = readSyncRuntime();
  return current?.clientStopping === true && current.pid === expected.pid && current.port === expected.port
    && current.attestationSecret === expected.attestationSecret && current.servingGeneration === expected.servingGeneration;
}

export interface StaleRuntimeDeps {
  ownScope?: RuntimeOwnerScope;
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: 0) => void;
  readStart?: (pid: number) => string | undefined;
  /** Platform format and bounds of a creation identity; only two valid, different identities prove PID reuse. */
  validIdentity?: (value: unknown) => boolean;
  observeOwner?: (owner: ClientStopOwner) => ClientStopOwnerStatus;
  teardownEvidence?: () => readonly unknown[];
  readRuntime?: () => RuntimePortState | null;
}

/** Only positive same-PID-space evidence can turn a stopping record into an offline view. */
export function staleStoppingRuntimeVerdict(record: RuntimePortState, deps: StaleRuntimeDeps = {}): "stale" | "preserve" {
  const own = deps.ownScope ?? runtimeOwnerScope();
  if (!record.clientStopping || !sameRuntimePidSpace(record.ownerScope, own)) return "preserve";
  let gone = false;
  let alive = false;
  try { (deps.kill ?? process.kill.bind(process))(record.pid, 0); alive = true; }
  catch (error) { gone = (error as NodeJS.ErrnoException).code === "ESRCH"; }
  if (alive && typeof record.startTime === "string" && record.startTime.length > 0) {
    try {
      const start = (deps.readStart ?? readClientStopProcessStart)(record.pid);
      const valid = deps.validIdentity ?? validCreationIdentity;
      gone = start !== undefined && valid(record.startTime) && valid(start) && record.startTime !== start;
    } catch { return "preserve"; }
  }
  if (!gone) return "preserve";
  if (record.clientStopOwner !== undefined) {
    if (!record.clientStopOwner || typeof record.clientStopOwner !== "object") return "preserve";
    const platform = deps.platform ?? process.platform;
    if (!(platform === "darwin" || platform === "win32" || (platform === "linux" && own.pidNamespace === INIT_PID_NAMESPACE_SCOPE))) return "preserve";
    try { if ((deps.observeOwner ?? observeClientStopOwner)(record.clientStopOwner) !== "confirmed-stale") return "preserve"; }
    catch { return "preserve"; }
  }
  try { return (deps.teardownEvidence ?? readLinkNativeTeardownEvidence)().length === 0 ? "stale" : "preserve"; }
  catch { return "preserve"; }
}

/** Capture and recheck under C. Proven no-runtime sync keeps its existing offline behavior. */
export function clientSyncRuntimeGuard(deps: StaleRuntimeDeps = {}): () => void {
  const read = deps.readRuntime ?? readSyncRuntime;
  const expected = read();
  const stale = !!expected?.clientStopping && staleStoppingRuntimeVerdict(expected, deps) === "stale";
  if (expected?.clientStopping && !stale) throw new ClientSyncRuntimeError("client_runtime_stopping");
  return () => {
    const current = read();
    if (stale) {
      if (!Bun.deepEquals(current, expected, true)) throw new ClientSyncRuntimeError("client_runtime_changed");
      if (!current || staleStoppingRuntimeVerdict(current, deps) !== "stale") throw new ClientSyncRuntimeError("client_runtime_stopping");
      return;
    }
    if (current?.clientStopping) throw new ClientSyncRuntimeError("client_runtime_stopping");
    if (!Bun.deepEquals(current, expected, true)) throw new ClientSyncRuntimeError("client_runtime_changed");
  };
}

/** Offline enrollment keeps the configured port. A published runtime must agree before apply. */
export function assertRouteIntentPort(port: number, deps: StaleRuntimeDeps = {}): void {
  const runtime = (deps.readRuntime ?? readSyncRuntime)();
  if (runtime?.clientStopping) {
    if (staleStoppingRuntimeVerdict(runtime, deps) === "stale") return;
    throw new ClientSyncRuntimeError("client_runtime_stopping");
  }
  if (runtime && runtime.port !== port) throw new ClientSyncRuntimeError("client_runtime_changed");
}

/** The same C transaction excludes every sync commit; never mark a replacement runtime. */
export function markClientRuntimeStopping(
  expected: Required<Pick<RuntimePortState, "pid" | "port" | "attestationSecret">>, stopOwner?: ClientStopOwner,
): void {
  withConfigMutationLockSync(() => {
    const current = readSyncRuntime();
    if (!current || current.pid !== expected.pid || current.port !== expected.port
      || current.attestationSecret !== expected.attestationSecret) {
      throw new ClientSyncRuntimeError("client_runtime_changed");
    }
    if (!current.clientStopping || (stopOwner && !Bun.deepEquals(current.clientStopOwner, stopOwner, true))) {
      writeRuntimePort({ ...current, clientStopping: true, ...(stopOwner ? { clientStopRequested: true, clientStopOwner: stopOwner } : {}) });
    }
  });
}

/** Finish only this parent's exact-runtime stop; sync stays fenced until its process exits. */
export function finishClientRuntimeStop(
  expected: Required<Pick<RuntimePortState, "pid" | "port" | "attestationSecret">>, stopOwner: ClientStopOwner,
): void {
  withConfigMutationLockSync(() => {
    const current = readSyncRuntime();
    if (current?.pid === expected.pid && current.port === expected.port
      && current.attestationSecret === expected.attestationSecret && current.clientStopRequested === true
      && Bun.deepEquals(current.clientStopOwner, stopOwner, true)) {
      const { clientStopOwner: _finished, ...retained } = current;
      writeRuntimePort({ ...retained, clientStopRequested: false });
    }
  });
}

/** Yield only for proved SQLite contention; storage/identity failures remain immediate refusals. */
export async function markClientRuntimeStoppingWithRetry(
  expected: Required<Pick<RuntimePortState, "pid" | "port" | "attestationSecret">>,
  deps: { mark?: () => void; sleep?: (ms: number) => Promise<unknown> } = {},
): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try { (deps.mark ?? (() => markClientRuntimeStopping(expected)))(); return true; }
    catch (error) {
      const cause = error instanceof ConfigMutationLockError ? error.cause : undefined;
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
      if ((code !== "SQLITE_BUSY" && code !== "SQLITE_LOCKED") || attempt === 19) return false;
      await (deps.sleep ?? Bun.sleep)(50);
    }
  }
  return false;
}
