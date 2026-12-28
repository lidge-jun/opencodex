/**
 * Explicit stdio MCP server exposing OpenCodex's configured Advisor model as `consult_advisor`.
 *
 * Designed for harnesses whose built-in models talk outside OpenCodex's proxy (such as WorkBuddy
 * built-in DeepSeek/Kimi/Hy3). Importing this module starts no timer, socket, or proxy.
 *
 * Each tool invocation shares a 45s default wait between setup and `POST /api/advisor/consult`
 * so hosts enforcing a ~60s MCP tool timeout receive a clean `in_progress` + `consultationId`
 * response and can resume waiting immediately without aborting slow reasoning advisors.
 */
import { PassThrough, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import type { RuntimeApiDeps } from "../cli/runtime-api";
import { formatAdvisorAdvice, formatAdvisorUnavailable } from "./context";

export const MCP_CONSULT_WAIT_MS = 45_000;
const MIN_MCP_CONSULT_WAIT_MS = 5_000;
// Stay safely below Bun's HTTP listener idleTimeout (255s).
const MAX_MCP_CONSULT_WAIT_MS = 240_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 5_000;
const MCP_TRANSPORT_MARGIN_MS = 1_000;

export function resolveDefaultMcpWaitMs(rawEnv: string | undefined = process.env.OCX_ADVISOR_MCP_WAIT_MS): number {
  if (!rawEnv) return MCP_CONSULT_WAIT_MS;
  const parsed = Number(rawEnv.trim());
  if (!Number.isFinite(parsed)) return MCP_CONSULT_WAIT_MS;
  return Math.min(MAX_MCP_CONSULT_WAIT_MS, Math.max(MIN_MCP_CONSULT_WAIT_MS, Math.floor(parsed)));
}

export const consultAdvisorInput = {
  question: z.string().max(32_000).optional().describe("Focused engineering question for the advisor model. Required when starting a new consultation."),
  context: z.string().max(400_000).optional().describe("Optional task background, failing commands/errors, file snippets, or draft notes."),
  workerModel: z.string().max(200).optional().describe("Optional caller/worker model identifier."),
  taskId: z.string().max(256).optional().describe("Stable task identifier used only to scope the adaptive per-task consultation limit."),
  sessionId: z.string().max(128).optional().describe("Client session identifier used only as a fallback scope for adaptive task budgets."),
  consultationId: z.string().max(128).optional().describe("Resume/poll an in-progress consultation returned by a prior consult_advisor call."),
  afterElapsedMs: z.number().int().min(0).optional().describe("Elapsed milliseconds from the previous in_progress result when polling so repeated poll calls stay distinct."),
};

export const CONSULT_ADVISOR_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  openWorldHint: true,
} as const;

export interface AdvisorMcpOptions extends RuntimeApiDeps {
  waitMs?: number;
  progressIntervalMs?: number;
  prepareRuntime?: () => Promise<void>;
}

export interface ConsultAdvisorToolInput {
  question?: string;
  context?: string;
  workerModel?: string;
  taskId?: string;
  sessionId?: string;
  consultationId?: string;
  afterElapsedMs?: number;
}

export interface McpToolTextResult {
  [key: string]: unknown;
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
}

function errorMessageFromBody(body: unknown, fallback: string): string {
  if (!body || typeof body !== "object") return fallback;
  const rec = body as { content?: unknown; error?: unknown };
  if (typeof rec.content === "string" && rec.content.trim().length > 0) return rec.content;
  if (rec.error && typeof rec.error === "object" && typeof (rec.error as { message?: unknown }).message === "string") {
    return (rec.error as { message: string }).message;
  }
  return fallback;
}

// A caller can stop waiting even when a shared preflight or a probe has not settled.
async function waitForSetup<T>(prepare: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await Promise.race([aborted.promise, prepare()]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function callAdvisorConsultApi(
  input: ConsultAdvisorToolInput,
  options: AdvisorMcpOptions = {},
  signal?: AbortSignal,
): Promise<McpToolTextResult> {
  const consultationId = input.consultationId?.trim();
  const question = input.question?.trim();
  if (!consultationId && !question) {
    return {
      isError: true,
      content: [{ type: "text", text: formatAdvisorUnavailable("manual", "Provide either a non-empty question or a consultationId.") }],
    };
  }
  const effectiveWaitMs = options.waitMs ?? resolveDefaultMcpWaitMs();
  // Model-controlled identifiers are budget labels, never filesystem authority. In particular,
  // do not forward them as sessionId/taskId, which the operator-facing API may use to select a
  // local transcript when contextMode is "full".
  const budgetId = input.taskId?.trim() || input.sessionId?.trim();
  const payload: Record<string, unknown> = consultationId
    ? { consultationId, waitMs: effectiveWaitMs }
    : {
        question,
        ...(input.context?.trim() ? { context: input.context.trim() } : {}),
        ...(input.workerModel?.trim() ? { workerModel: input.workerModel.trim() } : {}),
        ...(budgetId ? { budgetId } : {}),
        waitMs: effectiveWaitMs,
      };
  // Discovery only needs the MCP contract. Load authenticated proxy discovery
  // when a consultation is requested, including when polling an existing one.
  const { RuntimeApiError, runtimeBaseUrl, runtimeRequest } = await import("../cli/runtime-api");
  const deadline = new AbortController();
  const startedAt = performance.now();
  const timeoutMs = Math.max(0, effectiveWaitMs) + MCP_TRANSPORT_MARGIN_MS;
  const deadlineAt = Date.now() + timeoutMs;
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  let runtimePrepared = false;
  try {
    if (options.prepareRuntime) await waitForSetup(options.prepareRuntime, requestSignal);
    const baseUrl = options.baseUrl || await waitForSetup(
      () => runtimeBaseUrl(options, { deadlineAt, signal: requestSignal }),
      requestSignal,
    );
    requestSignal.throwIfAborted();
    if (options.prepareRuntime || !options.baseUrl) {
      // Reserve transport time for the result or polling ID, including after a cold start.
      const elapsedMs = performance.now() - startedAt;
      if (elapsedMs >= timeoutMs) {
        deadline.abort();
        requestSignal.throwIfAborted();
      }
      payload.waitMs = Math.max(0, Math.floor(effectiveWaitMs - elapsedMs));
    }
    runtimePrepared = true;
    const res = await runtimeRequest<Record<string, unknown>>(
      "/api/advisor/consult",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: requestSignal,
      },
      { ...options, baseUrl },
    );
    if (res.status === "in_progress" && typeof res.consultationId === "string") {
      const elapsed = typeof res.elapsedMs === "number" ? res.elapsedMs : 0;
      const nextCallArguments = { consultationId: res.consultationId, afterElapsedMs: elapsed };
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            status: "in_progress",
            consultationId: res.consultationId,
            advisorModel: res.advisorModel ?? null,
            elapsedMs: elapsed,
            afterElapsedMs: elapsed,
            nextCallArguments,
            instruction: `Advisor is still reasoning (${Math.round(elapsed / 1000)}s elapsed). Call consult_advisor again immediately with nextCallArguments (${JSON.stringify(nextCallArguments)}) to continue waiting without triggering duplicate-call guards.`,
          }),
        }],
      };
    }
    const text = typeof res.content === "string" && res.content.trim().length > 0
      ? res.content
      : formatAdvisorAdvice({
          advisorModel: typeof res.advisorModel === "string" ? res.advisorModel : "advisor",
          reason: "manual",
          advice: typeof res.advice === "string" ? res.advice : "",
          channel: "manual",
        });
    return { content: [{ type: "text", text }] };
  } catch (error) {
    const kind = runtimePrepared ? "manual" : "setup";
    if (deadline.signal.aborted && !signal?.aborted) {
      const timeout = `The local Advisor ${runtimePrepared ? "request" : "setup"} timed out`;
      const detail = consultationId ? `${timeout}. Poll the same consultationId again.`
        : runtimePrepared ? `${timeout}; the consultation may still be running. Do not resubmit the question.`
        : `${timeout}. You can retry after setup completes.`;
      return { isError: true, content: [{ type: "text", text: formatAdvisorUnavailable(kind, detail) }] };
    }
    if (error instanceof RuntimeApiError) {
      const detail = errorMessageFromBody(error.body, error.message);
      const formatted = error.body && typeof error.body === "object" && typeof (error.body as { content?: unknown }).content === "string"
        ? (error.body as { content: string }).content
        : formatAdvisorUnavailable(kind, detail);
      return { isError: true, content: [{ type: "text", text: formatted }] };
    }
    const msg = error instanceof Error ? error.message : String(error);
    return { isError: true, content: [{ type: "text", text: formatAdvisorUnavailable(kind, msg) }] };
  } finally {
    clearTimeout(timer);
  }
}

function createAdvisorServer(options: AdvisorMcpOptions, shutdown: AbortSignal, pending: Set<Promise<unknown>>): McpServer {
  const server = new McpServer(
    { name: "opencodex-advisor", version: "1.0.0" },
    {
      instructions:
        "Use consult_advisor for a high-risk decision, after repeated failed repairs, or when the user asks for independent verification. Skip routine turns. Send a focused question with relevant context and the actual workerModel when known. Adaptive policy requires a taskId or sessionId for each new consultation. Choose a distinct taskId for each task and reuse it throughout that task. Calls using only sessionId share one allowance across tasks in that session. If the result is in_progress, poll with the returned nextCallArguments until it completes.",
    },
  );

  server.registerTool(
    "consult_advisor",
    {
      description:
        "Consult OpenCodex's configured stronger advisor model for architecture review, root-cause debugging, or stuck repair analysis. It cannot execute commands or edit files. If status='in_progress' is returned, immediately call consult_advisor with nextCallArguments ({ consultationId, afterElapsedMs }) to receive the finished advice. If the reply is lost, do not resubmit the question. Poll only with the original consultationId.",
      inputSchema: z.object(consultAdvisorInput),
      annotations: CONSULT_ADVISOR_TOOL_ANNOTATIONS,
    },
    async (input, extra) => {
      if (shutdown.aborted) {
        return { isError: true, content: [{ type: "text" as const, text: formatAdvisorUnavailable("manual", "Advisor MCP server is closing.") }] };
      }
      const progressToken = extra.mcpReq._meta?.progressToken;
      let progressTimer: ReturnType<typeof setInterval> | undefined;
      if (progressToken !== undefined) {
        let step = 0;
        progressTimer = setInterval(() => {
          step += 1;
          void extra.mcpReq.notify({
            method: "notifications/progress",
            params: {
              progressToken,
              progress: step,
              message: "Advisor is still reasoning...",
            },
          }).catch(() => {});
        }, options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS);
      }
      const signal = AbortSignal.any([extra.mcpReq.signal, shutdown]);
      const task = callAdvisorConsultApi(input, options, signal);
      pending.add(task);
      try {
        return await task;
      } finally {
        if (progressTimer !== undefined) clearInterval(progressTimer);
        pending.delete(task);
      }
    },
  );

  return server;
}

/** Only the dedicated CLI owns its process. A blocked Bun pipe can keep it alive even after
 * the transport has detached. An embedded server must never terminate its caller. */
export async function runAdvisorMcpCli(options: AdvisorMcpOptions = {}): Promise<void> {
  if (!await runServer(options)) process.exit(Number(process.exitCode) || 1);
}

/** Final output may be incomplete at the deadline. Notify the host after detaching its streams. */
export async function serveAdvisorMcp(options: AdvisorMcpOptions & { onShutdownTimeout?: () => void } = {}): Promise<void> {
  if (!await runServer(options)) options.onShutdownTimeout?.();
}

// An embedding app may start another server before the previous write has
// settled. Share one late-error guard per actual output stream across those runs.
const writeGuards = new WeakMap<Writable, { pending: number; release: () => void }>();

function forwardOutput(stream: Writable, chunk: Uint8Array, complete: (error?: Error | null) => void): void {
  let guard = writeGuards.get(stream);
  if (!guard) {
    const release = (): void => {
      stream.off("error", release);
      stream.off("close", release);
      writeGuards.delete(stream);
    };
    guard = { pending: 0, release };
    writeGuards.set(stream, guard);
    stream.once("error", release);
    stream.once("close", release);
  }
  const current = guard;
  current.pending++;
  const settled = (): void => {
    if (--current.pending === 0 && writeGuards.get(stream) === current) current.release();
  };
  try {
    stream.write(chunk, error => {
      // A failing callback may precede the stream's error event.
      if (!error) settled();
      complete(error);
    });
  } catch (error) {
    settled();
    complete(error as Error);
  }
}

async function runServer(options: AdvisorMcpOptions): Promise<boolean> {
  const controller = new AbortController();
  const pending = new Set<Promise<unknown>>();
  // An SDK wire closes both directions on input EOF. Stop reading first so
  // serveStdio.close() can still send results for acknowledged subscriptions.
  const input = new PassThrough();
  let attached = false;
  const detachInput = (): void => {
    if (!attached) return;
    attached = false;
    const flowing = process.stdin.readableFlowing === true;
    process.stdin.unpipe(input);
    // Bun pauses stdin after the last pipe even with a separate host listener.
    if (flowing && !process.stdin.destroyed && !process.stdin.readableEnded
      && process.stdin.listenerCount("data") > 0) process.stdin.resume();
  };
  const stop = (): void => {
    detachInput();
    controller.abort();
  };
  const done = new Promise<void>(resolve => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
  // Own the SDK's drain waiters. Destroying this stream releases them without
  // emitting a synthetic error on, or closing, the caller's stdout.
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, complete) {
      forwardOutput(process.stdout, chunk, complete);
    },
  });
  const closed = new Promise<void>(resolve => output.once("close", resolve));
  const failed = (error: Error): void => { output.destroy(error); };
  // The wire outlives a discovery probe that the SDK discards during negotiation.
  const wire = new class extends StdioServerTransport {
    override async close(): Promise<void> {
      try {
        await super.close();
      } finally {
        stop();
      }
    }
  }(input, output);
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
  process.stdin.once("error", stop);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdout.on("error", failed);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const transport = serveStdio(() => createAdvisorServer(options, controller.signal, pending), { transport: wire });
    if (process.stdin.readableEnded || process.stdin.destroyed) stop();
    else {
      attached = true;
      process.stdin.pipe(input, { end: false });
    }
    await done;
    // Closing sends a final result to each live subscription. Give all of them
    // one grace period, even if the host keeps stdin open and stops reading.
    const expired = new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), 1_000);
    });
    const graceful = Promise.allSettled([transport.close(), ...pending]).then(async () => {
      // An ordinary response, too, may still be waiting for the reader.
      output.end();
      await closed;
      return true;
    });
    return await Promise.race([graceful, expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.stdin.off("end", stop);
    process.stdin.off("close", stop);
    process.stdin.off("error", stop);
    detachInput();
    input.destroy();
    try {
      await wire.close();
    } finally {
      if (!output.destroyed) output.destroy(new Error("Advisor MCP output closed"));
      await closed;
      process.stdout.off("error", failed);
    }
  }
}
