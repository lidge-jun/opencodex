/**
 * Mistral Vibe over the Agent Client Protocol (`vibe-acp`), separate from the Mistral API provider.
 *
 * One local child per turn, in a fresh private workspace, with an allowlisted environment that
 * never carries a Mistral API key: Vibe owns its sign-in, and a Vibe turn never falls back to the
 * Mistral API. The adapter is runTurn-only. A missing executable, a signed-out Vibe, an exhausted
 * allowance or a protocol failure ends the turn with a fixed proxy message; nothing the child
 * writes on stderr, and no child error text, reaches the client.
 */
import { getConfigDir } from "../../config/paths";
import { debugProviderDiagnostic } from "../../lib/debug";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import {
  MAX_ACP_LINE_BYTES, MAX_ACP_TOTAL_BYTES, buildVibePrompt, classifyFrame, classifyVibeError, initializeFrame,
  methodNotFoundFrame, permissionCancelledFrame, sessionCancelFrame, sessionNewFrame, sessionPromptFrame, sessionUpdateEvent,
  type JsonRpcId,
} from "./acp";
import { VIBE_ACP_INSTALL_HINT, readVibeAcpExecutable, resolveVibeAcpBinary } from "./binary";
import { InvalidProviderEgressError, vibeAcpEnv } from "./env";
import { vibeAcpPolicyRefusal } from "./policy";
import {
  VibeAcpCleanupError, createVibeTurnWorkspace, defaultVibeAcpSpawn, reapVibeProcessTree, vibeSpawnCreatedNoProcess,
  type VibeAcpChild, type VibeAcpSpawn, type VibeTurnWorkspace,
} from "./process";

/** Identity URL only: the transport is stdio and this URL is never fetched. */
export const VIBE_ACP_IDENTITY_URL = "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides";

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const KILL_GRACE_MS = 2_000;
const CANCEL_SETTLE_MS = 3_000;
const REAP_TIMEOUT_MS = 5_000;
const MAX_STDERR_BYTES = 64 * 1024;

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;
export type VibeAcpFailureCode =
  | "vibe_acp_unavailable" | "vibe_acp_auth_required" | "vibe_acp_allowance_exhausted"
  | "vibe_acp_protocol" | "vibe_acp_refused" | "vibe_acp_turn_limit" | "vibe_acp_timeout" | "vibe_acp_invalid_proxy";

const MESSAGES: Record<VibeAcpFailureCode, string> = {
  vibe_acp_unavailable: "Mistral Vibe (vibe-acp) could not be started.",
  vibe_acp_auth_required: "Mistral Vibe is not signed in. Run `vibe` on the proxy host to sign in, then retry.",
  vibe_acp_allowance_exhausted: "Mistral Vibe reported that its usage allowance is exhausted. OpenCodex does not retry this turn with a Mistral API key; select the Mistral API provider for a separate conversation if you want API billing.",
  vibe_acp_protocol: "Mistral Vibe (ACP) ended the turn without a valid ACP answer.",
  vibe_acp_refused: "Mistral Vibe declined to answer this turn.",
  vibe_acp_turn_limit: "Mistral Vibe stopped at its turn request limit before finishing.",
  vibe_acp_timeout: "Mistral Vibe did not finish the turn in time.",
  vibe_acp_invalid_proxy: "The Mistral Vibe (ACP) provider proxy configuration is invalid.",
};

export function vibeAcpFailure(code: VibeAcpFailureCode, detail?: string): ErrorEvent {
  debugProviderDiagnostic("vibe-acp", "failure", { code });
  const message = detail ? `${MESSAGES[code]} (${detail})` : MESSAGES[code];
  if (code === "vibe_acp_auth_required") return { type: "error", status: 401, errorType: "authentication_error", code, message, retryable: false };
  if (code === "vibe_acp_allowance_exhausted") return { type: "error", status: 429, errorType: "rate_limit_error", code, message, retryable: false };
  if (code === "vibe_acp_refused" || code === "vibe_acp_invalid_proxy") return { type: "error", status: 400, errorType: "invalid_request_error", code, message, retryable: false };
  const status = code === "vibe_acp_unavailable" ? 503 : 502;
  return { type: "error", status, errorType: status === 503 ? "api_error" : "upstream_error", code, message, retryable: false };
}

export interface VibeAcpDeps {
  spawn?: VibeAcpSpawn;
  resolveBinary?: () => string | undefined;
  createWorkspace?: () => Promise<VibeTurnWorkspace>;
  reap?: (child: VibeAcpChild) => Promise<void>;
  hostEnv?: NodeJS.ProcessEnv;
  clientVersion?: string;
  turnTimeoutMs?: number;
  /** Override the request-scope locality for tests. */
  local?: boolean;
}

export function createVibeAcpAdapter(provider: OcxProviderConfig, deps: VibeAcpDeps = {}): ProviderAdapter {
  const spawnChild = deps.spawn ?? defaultVibeAcpSpawn;
  const resolveBinary = deps.resolveBinary ?? (() => resolveVibeAcpBinary(deps.hostEnv ?? process.env));
  const makeWorkspace = deps.createWorkspace ?? (() => createVibeTurnWorkspace(getConfigDir()));
  const reap = (child: VibeAcpChild): Promise<void> => deps.reap ? deps.reap(child) : reapVibeProcessTree(child, KILL_GRACE_MS, REAP_TIMEOUT_MS);
  const turnTimeoutMs = deps.turnTimeoutMs ?? TURN_TIMEOUT_MS;

  return {
    name: "vibe-acp",
    reportsPhysicalSends: true,

    buildRequest() {
      return { url: provider.baseUrl || VIBE_ACP_IDENTITY_URL, method: "POST", headers: {}, body: "" };
    },

    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield vibeAcpFailure("vibe_acp_protocol", "runTurn only");
    },

    async runTurn(parsed: OcxParsedRequest, incoming: IncomingMeta, emit: (event: AdapterEvent) => void) {
      if (incoming.abortSignal?.aborted) return;
      const refusal = vibeAcpPolicyRefusal({
        headers: incoming.headers, body: parsed._rawBody, inboundTransport: incoming.inboundTransport,
        unattendedHttpTurn: incoming.agyAcpUnattendedHttpTurn, comboAttempt: incoming.comboAttempt,
        subagentFallback: incoming.subagentFallback, internalDecisionCall: incoming.internalDecisionCall,
        ...(deps.local !== undefined ? { local: deps.local } : {}),
      });
      if (refusal) {
        emit({ type: "error", status: refusal.status, errorType: refusal.errorType, code: refusal.code, message: refusal.message, retryable: false });
        return;
      }
      const binary = resolveBinary();
      const executable = binary ? readVibeAcpExecutable(binary) : undefined;
      if (!executable) {
        emit(vibeAcpFailure("vibe_acp_unavailable", VIBE_ACP_INSTALL_HINT));
        return;
      }
      let workspace: VibeTurnWorkspace;
      try {
        workspace = await makeWorkspace();
      } catch {
        emit(vibeAcpFailure("vibe_acp_unavailable", "no private workspace could be created"));
        return;
      }
      try {
        await driveTurn(executable, workspace, parsed, incoming, emit);
      } catch (error) {
        if (!(error instanceof VibeAcpCleanupError)) throw error;
        emit({ type: "error", status: 502, errorType: "upstream_error", code: "vibe_acp_protocol", message: error.message, retryable: false });
      }
    },
  };

  async function driveTurn(binary: string, workspace: VibeTurnWorkspace, parsed: OcxParsedRequest, incoming: IncomingMeta, emit: (event: AdapterEvent) => void): Promise<void> {
    let childEnv: Record<string, string>;
    try {
      childEnv = vibeAcpEnv(workspace, provider, deps.hostEnv ?? process.env);
    } catch (error) {
      await workspace.remove();
      if (!(error instanceof InvalidProviderEgressError)) throw error;
      emit(vibeAcpFailure("vibe_acp_invalid_proxy"));
      return;
    }
    let child: VibeAcpChild;
    try {
      child = spawnChild(binary, [], { cwd: workspace.dir, env: childEnv });
    } catch {
      await workspace.remove();
      emit(vibeAcpFailure("vibe_acp_unavailable", VIBE_ACP_INSTALL_HINT));
      return;
    }

    type Pending = "initialize" | "session/new" | "prompt";
    const outstanding = new Map<JsonRpcId, Pending>();
    let nextId = 1;
    let sessionId: string | undefined;
    let settled = false;
    let cancelling = false;
    let sawFrame = false;
    let childGone = false;
    let buffer = "";
    let totalBytes = 0;
    let stderrBytes = 0;
    let outcome: { event?: AdapterEvent; error?: unknown } | undefined;
    let resolveTurn!: () => void;
    const finished = new Promise<void>(resolve => { resolveTurn = resolve; });
    const timers: ReturnType<typeof setTimeout>[] = [];

    const finish = (result: { event?: AdapterEvent; error?: unknown }): void => {
      if (settled) return;
      settled = true;
      outcome = result;
      resolveTurn();
    };
    const fail = (code: VibeAcpFailureCode, detail?: string): void => finish({ event: vibeAcpFailure(code, detail) });
    const write = (frame: object): boolean => {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
      stdin.write(`${JSON.stringify(frame)}\n`);
      return true;
    };
    const request = (kind: Pending, build: (id: JsonRpcId) => object): void => {
      const id = nextId++;
      outstanding.set(id, kind);
      if (!write(build(id))) fail("vibe_acp_protocol", "request pipe closed");
    };

    const onAbort = (): void => {
      if (settled || cancelling) return;
      cancelling = true;
      if (sessionId) write(sessionCancelFrame(sessionId));
      timers.push(setTimeout(() => finish({}), CANCEL_SETTLE_MS));
      if (!sessionId) finish({});
    };

    const sendPrompt = (): void => {
      if (settled || !sessionId) return;
      const promptId = nextId++;
      const line = `${JSON.stringify(sessionPromptFrame(promptId, sessionId, buildVibePrompt(parsed)))}\n`;
      if (Buffer.byteLength(line, "utf8") > MAX_ACP_LINE_BYTES) return fail("vibe_acp_protocol", "prompt exceeds the frame limit");
      const refuse = (error: unknown): void => finish({ error });
      const decision = incoming.sendBudget?.reserveDispatch({ sendClass: "transient", targetKey: VIBE_ACP_IDENTITY_URL });
      if (decision && !decision.allowed) return refuse(new SendBudgetExhaustedError());
      const permit = decision?.permit;
      const dispatch = async (): Promise<void> => {
        try {
          await Promise.resolve();
          if (settled) return;
          if (incoming.abortSignal?.aborted) return onAbort();
          incoming.beforePhysicalSend?.();
          if (permit && !permit.use()) return refuse(new SendBudgetExhaustedError());
          incoming.onPhysicalSend?.({ ordinal: 1 });
          outstanding.set(promptId, "prompt");
          const stdin = child.stdin;
          if (!stdin || stdin.destroyed || stdin.writableEnded) return fail("vibe_acp_protocol", "prompt pipe closed");
          stdin.write(line);
        } catch (error) {
          refuse(error);
        }
      };
      const sending = permit?.execute ? permit.execute(dispatch) : dispatch();
      void sending.catch(refuse).finally(() => permit?.release());
    };

    const onResponse = (id: JsonRpcId, result: unknown, error: { code?: unknown; message?: unknown; data?: unknown } | undefined): void => {
      const kind = outstanding.get(id);
      if (!kind) return;
      outstanding.delete(id);
      if (error) {
        if (kind === "prompt" && cancelling) return finish({});
        const failure = classifyVibeError(error);
        if (failure === "auth_required") return fail("vibe_acp_auth_required");
        if (failure === "allowance_exhausted") return fail("vibe_acp_allowance_exhausted");
        const code = typeof error.code === "number" && Number.isSafeInteger(error.code) ? `, code ${error.code}` : "";
        return fail("vibe_acp_protocol", `${kind} failed${code}`);
      }
      const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
      if (kind === "initialize") {
        if (r.protocolVersion !== 1) return fail("vibe_acp_protocol", "unsupported protocol version");
        return request("session/new", id => sessionNewFrame(id, workspace.dir));
      }
      if (kind === "session/new") {
        if (typeof r.sessionId !== "string" || r.sessionId.length === 0 || r.sessionId.length > 512) return fail("vibe_acp_protocol", "session/new returned no session");
        sessionId = r.sessionId;
        if (incoming.abortSignal?.aborted) return onAbort();
        return sendPrompt();
      }
      const stopReason = r.stopReason;
      if (stopReason === "end_turn") return finish({ event: { type: "done" } });
      if (stopReason === "max_tokens") return finish({ event: { type: "done", stopReason: "max_tokens" } });
      if (stopReason === "cancelled") return cancelling ? finish({}) : fail("vibe_acp_protocol", "the agent cancelled the turn");
      if (stopReason === "refusal") return fail("vibe_acp_refused");
      if (stopReason === "max_turn_requests") return fail("vibe_acp_turn_limit");
      return fail("vibe_acp_protocol", "unknown stop reason");
    };

    const onLine = (line: string): void => {
      if (settled || line.trim().length === 0) return;
      let value: unknown;
      try { value = JSON.parse(line); } catch { return fail("vibe_acp_protocol", "non-JSON output"); }
      const frame = classifyFrame(value);
      if (frame.kind === "invalid") return fail("vibe_acp_protocol", "invalid frame");
      sawFrame = true;
      if (frame.kind === "response") return onResponse(frame.id, frame.result, frame.error);
      if (frame.kind === "request") {
        // A permission ask is declined; tools Vibe's own policy runs without asking are not seen here.
        write(frame.method === "session/request_permission" ? permissionCancelledFrame(frame.id) : methodNotFoundFrame(frame.id));
        return;
      }
      if (frame.method === "session/update" && sessionId && !cancelling) {
        const event = sessionUpdateEvent(frame.params, sessionId);
        if (event) emit(event);
      }
    };

    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk: string | Buffer) => {
      if (settled) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      totalBytes += Buffer.byteLength(text, "utf8");
      if (totalBytes > MAX_ACP_TOTAL_BYTES) return fail("vibe_acp_protocol", "output limit exceeded");
      buffer += text;
      let index: number;
      while (!settled && (index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        onLine(line);
      }
      if (Buffer.byteLength(buffer, "utf8") > MAX_ACP_LINE_BYTES) fail("vibe_acp_protocol", "line limit exceeded");
    });
    // stderr is drained so the child never blocks, and never surfaced.
    child.stderr?.on("data", (chunk: string | Buffer) => { stderrBytes += chunk.length; if (stderrBytes > MAX_STDERR_BYTES) stderrBytes = MAX_STDERR_BYTES; });
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (vibeSpawnCreatedNoProcess(child, error)) childGone = true;
      fail("vibe_acp_unavailable", VIBE_ACP_INSTALL_HINT);
    });
    child.on("exit", () => {
      childGone = true;
      if (settled) return;
      if (cancelling) return finish({});
      fail(sawFrame ? "vibe_acp_protocol" : "vibe_acp_unavailable", sawFrame ? "vibe-acp exited before the turn finished" : VIBE_ACP_INSTALL_HINT);
    });
    incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });
    timers.push(setTimeout(() => fail("vibe_acp_timeout"), turnTimeoutMs));

    request("initialize", id => initializeFrame(id, deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0"));
    await finished;

    for (const timer of timers) clearTimeout(timer);
    incoming.abortSignal?.removeEventListener("abort", onAbort);
    let cleanupError: unknown;
    try {
      // A spawn that never created a process has nothing to reap; an exited leader still has its group reaped.
      if (child.pid !== undefined) await reap(child);
    } catch (error) {
      cleanupError = error;
    }
    try { await workspace.remove(); } catch (error) { cleanupError ??= error; }
    if (outcome?.error) throw outcome.error;
    const result = outcome?.event && !(cancelling && outcome.event.type === "error") ? outcome.event : undefined;
    if (result) emit(result);
    if (cleanupError) {
      // The turn already has its terminal; a cleanup failure is reported once, not as a second terminal.
      if (result) console.warn(cleanupError instanceof Error ? cleanupError.message : "Mistral Vibe (ACP) cleanup failed.");
      else throw cleanupError;
    }
  }
}
