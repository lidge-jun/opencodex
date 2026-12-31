import { randomUUID } from "node:crypto";
import type { CodexCliApplyResult } from "./cli-update-apply";
import type { CodexCliUpdateChannel, CodexCliUpdatePlan } from "./cli-update-plan";
import type { CodexCliUpdateInspectionSnapshot } from "./cli-update-inspection-context";
import { trustedNodeLauncherContext } from "../cli/launcher-context";
import { spawnWorker } from "../lib/worker-embed";
import { isStandaloneBinary } from "../lib/standalone";
import { recoverClosedCodexCliUpdateWorker } from "./cli-update-worker-recovery";
import {
  codexCliSelectionGateState,
  cancelCodexCliUpdateFence,
  codexCliUpdateSelectionGate,
  createCodexCliUpdateFence,
  allocateCodexCliUpdateGateOwner,
} from "./cli-update-selection-gate";
import type { CodexCliUpdateWorkerReply, CodexCliUpdateWorkerRunMessage } from "./cli-update-worker";

/** Grace for the Worker's close after a valid reply before the run goes ambiguous. */
const WORKER_CLOSE_GRACE_MS = 10_000;

interface LiveJobRecord {
  /** Fence CAS plus async cancel delivery; false when the fence already moved. */
  readonly cancel: () => boolean;
  readonly settled: () => boolean;
  readonly workerClosed: () => boolean;
}

const liveJobs = new Map<string, LiveJobRecord>();
const recoveryJobs = new Map<string, () => void>();
/** Explicit reconciliation request; only the original Worker can observe its
 * original native Job. This never reruns apply or changes the earlier receipt.
 */
export function recoverCodexCliUpdateWorkerJob(jobId: string): boolean {
  const recover = recoveryJobs.get(jobId);
  if (!recover) return false;
  recover(); return true;
}
const unjoinedWorkers = new Set<Worker>();
let unjoinedWorkerClosedTotal = 0;

/**
 * Parent cancellation for one in-flight job: CASes that job's fence
 * PREPARING -> CANCELLED and, only when that word was won, posts the async
 * "cancel" message that aborts the worker's real AbortSignal. False when the
 * job is unknown here or its fence already committed/cancelled — a lost CAS
 * never reaches the worker, so a post-COMMITTED cancel stays deferred.
 */
export function cancelCodexCliUpdateWorkerJob(jobId: string): boolean {
  return liveJobs.get(jobId)?.cancel() ?? false;
}

/** Workers that settled ambiguous while still alive; evidence, not a leak counter. */
export function codexCliUpdateUnjoinedWorkerCount(): number {
  return unjoinedWorkers.size;
}

export function codexCliUpdateUnjoinedWorkerClosedTotal(): number {
  return unjoinedWorkerClosedTotal;
}

export interface CodexCliUpdateWorkerDiagnostics {
  readonly gate: "free" | "parent_write" | "worker_commit" | "unrecognized";
  readonly liveJobs: readonly {
    readonly jobId: string;
    readonly settled: boolean;
    readonly workerClosed: boolean;
  }[];
  readonly unjoinedWorkers: number;
  readonly unjoinedWorkerClosedTotal: number;
}

export function codexCliUpdateWorkerDiagnostics(): CodexCliUpdateWorkerDiagnostics {
  return {
    gate: codexCliSelectionGateState(),
    liveJobs: [...liveJobs.entries()].map(([jobId, record]) => ({
      jobId, settled: record.settled(), workerClosed: record.workerClosed(),
    })),
    unjoinedWorkers: unjoinedWorkers.size,
    unjoinedWorkerClosedTotal,
  };
}

export interface CodexCliUpdateWorkerSpawnOptions {
  /** Frozen launcher snapshot; default captures the trusted context at call time. */
  readonly snapshot?: CodexCliUpdateInspectionSnapshot;
  /** Only the existing management routes opt in. No candidate travels with this flag. */
  readonly desktopDashboard?: true;
  /** Optional external abort: fires the same fence CAS as cancelCodexCliUpdateWorkerJob. */
  readonly signal?: AbortSignal;
  /** Test seam: spawn a fixture Worker instead of the bundled entrypoint. */
  readonly spawnWorkerFn?: (devUrl: string, key: string) => Worker;
  readonly closeGraceMs?: number;
  readonly env?: { readonly CODEX_HOME?: string; readonly OPENCODEX_HOME?: string };
}

type DispatchSettlement =
  | { readonly kind: "reply"; readonly reply: CodexCliUpdateWorkerReply }
  | { readonly kind: "spawn_failed" }
  | { readonly kind: "unsettled" };

const APPLY_OUTCOMES: ReadonlySet<string> = new Set(["refused", "applied", "not_applied", "ambiguous"]);

function isPlausibleWorkerReply(
  data: unknown,
  requestId: string,
  jobId: string,
  operation: "plan" | "apply",
): data is CodexCliUpdateWorkerReply {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const o = data as Record<string, unknown>;
  if (o.requestId !== requestId || o.jobId !== jobId) return false;
  if (o.type === "error") return typeof o.message === "string";
  if (o.type !== "done" || o.operation !== operation) return false;
  if (operation === "plan") {
    return !!o.plan && typeof o.plan === "object" && !Array.isArray(o.plan);
  }
  const result = o.result;
  return !!result && typeof result === "object" && !Array.isArray(result)
    && APPLY_OUTCOMES.has((result as { outcome?: unknown }).outcome as string)
    && typeof (result as { reason?: unknown }).reason === "string";
}

function trackUnjoined(worker: Worker, alreadyClosed: boolean): void {
  if (unjoinedWorkers.has(worker)) return;
  if (alreadyClosed) {
    // The close is already evidenced; keep the diagnostic without pretending
    // a dead Worker is a live leak.
    unjoinedWorkerClosedTotal++;
    warnIfCommitGateHeld();
    return;
  }
  unjoinedWorkers.add(worker);
  worker.addEventListener("close", () => {
    if (!unjoinedWorkers.delete(worker)) return;
    unjoinedWorkerClosedTotal++;
    warnIfCommitGateHeld();
  }, { once: true });
}

function warnIfCommitGateHeld(): void {
  if (codexCliSelectionGateState() !== "worker_commit") return;
  console.warn(
    "[opencodex] a Codex CLI update worker closed while the shared selection gate still reads"
    + " worker_commit; admission awaits owner-scoped terminal evidence — inspect"
    + " codexCliUpdateWorkerDiagnostics() before retrying a busy operation",
  );
}

interface DispatchState {
  settled: boolean;
  closed: boolean;
}

function dispatchWorker(
  worker: Worker,
  message: CodexCliUpdateWorkerRunMessage,
  options: CodexCliUpdateWorkerSpawnOptions,
  state: DispatchState,
): Promise<DispatchSettlement> {
  return new Promise<DispatchSettlement>(resolve => {
    let reply: CodexCliUpdateWorkerReply | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: DispatchSettlement) => {
      if (state.settled) return;
      state.settled = true;
      if (grace) clearTimeout(grace);
      resolve(value);
    };
    // Every non-reply terminal signal keeps the possibly-live Worker tracked:
    // it can still own an installer child the ledger must report as unknown.
    const unsettled = () => {
      if (state.settled) return;
      trackUnjoined(worker, state.closed);
      finish({ kind: "unsettled" });
    };
    worker.onmessage = (event: MessageEvent<unknown>) => {
      // A settled or already-closed dispatch ignores late traffic entirely:
      // a duplicate or post-close message must not re-arm the grace timer,
      // attach listeners or re-add the Worker to the unjoined set. Once a
      // valid reply is stored it is authoritative: a run-once Worker cannot
      // legitimately send a second result, so a late "better" duplicate or a
      // trailing error reply never replaces the first correlated payload.
      if (state.settled || state.closed || reply !== undefined) return;
      const data = event.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        unsettled();
        return;
      }
      const m = data as Record<string, unknown>;
      // A reply naming different ids belongs to someone else; ignoring it is
      // not the same as accepting it.
      if (m.requestId !== message.requestId || m.jobId !== message.jobId) return;
      if (!isPlausibleWorkerReply(data, message.requestId, message.jobId, message.operation)) {
        unsettled();
        return;
      }
      // done alone is not terminal evidence: the Worker's own close still has
      // to be observed, and within the grace a late close still settles reply.
      // The reply is stored once; the single close handler below decides.
      reply = data as CodexCliUpdateWorkerReply;
      grace = setTimeout(() => unsettled(), options.closeGraceMs ?? WORKER_CLOSE_GRACE_MS);
    };
    worker.addEventListener("messageerror", () => unsettled());
    worker.addEventListener("close", () => {
      state.closed = true;
      recoverClosedCodexCliUpdateWorker(message.gate, message.fence, message.owner!, message.requestId,
        message.env?.OPENCODEX_HOME);
      if (grace) clearTimeout(grace);
      if (reply !== undefined) finish({ kind: "reply", reply });
      else unsettled();
    }, { once: true });
    worker.onerror = () => unsettled();
    try {
      worker.postMessage(message);
    } catch {
      // A synchronous post failure leaves delivery uncertain: the thread is
      // alive and may (or may not) have received the run. Unknown work must
      // never be downgraded to a provable pre-run refusal.
      unsettled();
    }
  });
}

function applyFallback(planId: string, settled: DispatchSettlement): CodexCliApplyResult {
  return Object.freeze(
    settled.kind === "spawn_failed"
      ? {
          outcome: "refused" as const, reason: "preparation_failed", planId,
          installedVersion: null, targetVersion: null, installerExitCode: null,
          leaseRetained: false, verificationPid: null, cleanupErrors: Object.freeze([]),
        }
      : {
          outcome: "ambiguous" as const, reason: "job_result_unknown", planId,
          installedVersion: null, targetVersion: null, installerExitCode: null,
          leaseRetained: true, verificationPid: null, cleanupErrors: Object.freeze([]),
        },
  );
}

async function runInWorker(
  operation: "plan" | "apply",
  fields: { readonly planId?: string; readonly channel?: CodexCliUpdateChannel },
  options: CodexCliUpdateWorkerSpawnOptions & { readonly jobId?: string },
): Promise<DispatchSettlement> {
  const jobId = options.jobId ?? randomUUID();
  const requestId = randomUUID();
  const fence = createCodexCliUpdateFence();
  const owner = allocateCodexCliUpdateGateOwner(codexCliUpdateSelectionGate());
  const snapshot = options.snapshot !== undefined
    ? options.snapshot
    : trustedNodeLauncherContext()?.codexCliInspectionEnv ?? null;
  let worker: Worker;
  try {
    const injectedSpawn = options.spawnWorkerFn;
    worker = injectedSpawn === undefined || injectedSpawn === null
      ? spawnWorker(new URL("./cli-update-worker.ts", import.meta.url).href, "cli-update-worker")
      : injectedSpawn(new URL("./cli-update-worker.ts", import.meta.url).href, "cli-update-worker");
  } catch {
    // Spawn threw before the run message existed: provably no job code ran.
    return { kind: "spawn_failed" };
  }
  const state: DispatchState = { settled: false, closed: false };
  const cancel = () => {
    if (!cancelCodexCliUpdateFence(fence)) return false;
    // Async cancel delivery only rides a won CAS: the worker's real
    // AbortSignal aborts its in-flight fetchArtifact download, while the
    // fence remains the synchronous-section channel. A post-COMMITTED cancel
    // loses the CAS and is never posted, so the live child keeps its close.
    try { worker.postMessage({ type: "cancel", requestId, jobId }); } catch { /* already closing */ }
    return true;
  };
  liveJobs.set(jobId, {
    cancel,
    settled: () => state.settled,
    workerClosed: () => state.closed,
  });
  const signal = options.signal;
  const onAbort = () => { cancel(); };
  try {
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const message: CodexCliUpdateWorkerRunMessage = {
      type: "run",
      requestId,
      jobId,
      operation,
      ...(fields.planId !== undefined ? { planId: fields.planId } : {}),
      ...(fields.channel !== undefined ? { channel: fields.channel } : {}),
      snapshot,
      ...(options.desktopDashboard === true && !snapshot && process.platform === "win32" && isStandaloneBinary()
        ? { desktopDashboard: true as const } : {}),
      gate: codexCliUpdateSelectionGate(),
      fence,
      owner,
      ...(options.env ? { env: options.env } : {}),
    };
    const recover = () => {
      try { worker.postMessage({ type: "recover", requestId, jobId }); } catch { /* no terminal evidence */ }
    };
    recoveryJobs.set(jobId, recover);
    worker.addEventListener("close", () => { if (recoveryJobs.get(jobId) === recover) recoveryJobs.delete(jobId); }, { once: true });
    return await dispatchWorker(worker, message, options, state);
  } finally {
    liveJobs.delete(jobId);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Run one confirmed apply in a fresh Worker. Results are the worker realm's
 * own CodexCliApplyResult verbatim; dispatch failures synthesize the two
 * honest fallbacks (refused preparation_failed only when no job code provably
 * ran, otherwise ambiguous job_result_unknown with the lease unknown).
 */
export async function runCodexCliUpdateApplyInWorker(
  planId: string,
  options: CodexCliUpdateWorkerSpawnOptions & { readonly jobId?: string } = {},
): Promise<CodexCliApplyResult> {
  const settled = await runInWorker("apply", { planId }, options);
  if (settled.kind === "reply" && settled.reply.type === "done" && settled.reply.operation === "apply") {
    return settled.reply.result;
  }
  return applyFallback(planId, settled);
}

export async function runCodexCliUpdatePlanInWorker(
  options: CodexCliUpdateWorkerSpawnOptions & { readonly channel?: CodexCliUpdateChannel } = {},
): Promise<CodexCliUpdatePlan> {
  const settled = await runInWorker("plan", { channel: options.channel ?? "latest" }, options);
  if (settled.kind === "reply" && settled.reply.type === "done" && settled.reply.operation === "plan") {
    return settled.reply.plan;
  }
  throw new Error("plan_unavailable");
}
