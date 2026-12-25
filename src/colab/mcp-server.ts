/**
 * `ocx colab mcp`: Google Colab as tools for a coding agent, over stdio.
 *
 * The process holds no Google credential. It passes requests to the running proxy, which owns the
 * sign-in, the runtimes and the jobs, and it reads and writes the user's local files itself. The
 * agent decides about hardware, sessions, lifetime and files; the descriptions below tell it what it
 * needs for that. Importing this module starts nothing.
 */
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { LocalFileError, MAX_CODE_CHARS, readCodeFile, resolveAllowedFolders, type AllowedFolders } from "./local-files";
import { ColabToolError, MAY_RUN, openColabProxy, SHORT_REQUEST_MS, type ColabProxyDeps, type SendToColab } from "./mcp-proxy";
import { failureFields, jobFields, statusFields, type SentJob, type ToolFields } from "./mcp-results";
import { startDownload, startUpload, Transfers } from "./mcp-transfers";
import type { ColabStatus } from "./status";

export const COLAB_MCP_WAIT_MS = 45_000;
const MIN_WAIT_MS = 5_000;
// Below the 255 s after which the proxy's listener closes an idle connection.
const MAX_WAIT_MS = 240_000;
/** Many clients end a tool call after 60 s, so an answer has to arrive before that. */
const ANSWER_MARGIN_MS = 10_000;
const PROGRESS_INTERVAL_MS = 5_000;
const ROOTS_TIMEOUT_MS = 5_000;

export function colabMcpWaitMs(raw: string | undefined = process.env.OCX_COLAB_MCP_WAIT_MS): number {
  const wanted = Number(raw?.trim() || Number.NaN);
  return Number.isFinite(wanted) ? Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.floor(wanted))) : COLAB_MCP_WAIT_MS;
}

const INSTRUCTIONS = `Google Colab gives you Linux machines in Google's cloud on the user's own Colab plan: CPU, GPU, TPU, high memory. Use it on your own initiative, without asking, for work that is long or heavy for this PC: long tests and builds, big data, OCR, transcription, running or training models, anything that needs a GPU or more memory.
You choose hardware, runtimes, sessions, lifetime and files. Start with colab_status, then colab_run.
A machine starts empty: upload what you need or fetch it with code, and download results before the runtime stops. It is Linux, so it proves nothing about Windows or macOS.
A long job answers status "in_progress" and keeps running: continue with colab_job and next_call_arguments. It also goes on when a call ended without an answer: find it in colab_status before you send code or a file again.
Never send login data, tokens or passwords to Colab.`;

const runtime = z.string().min(1).max(63);
const remotePath = z.string().min(1).max(4_096);
const localPath = z.string().min(1).max(32_767);
const accelerator = (fallback: string) => z.string().min(1).max(40).optional().describe(`CPU, or a GPU or TPU name from colab_status such as T4. ${fallback}`);
const highMemory = z.boolean().optional().describe("More memory, where colab_status lists it.");
const idleMinutes = z.number().int().min(1).max(720).optional().describe("Stop the runtime after this many minutes without a job or file transfer; looking at colab_status does not count. Default 30.");

export interface ColabMcpOptions extends ColabProxyDeps {
  /** `--root` values: the only folders for local files when given. */
  roots?: readonly string[];
  waitMs?: number;
  progressIntervalMs?: number;
}

interface ToolCall {
  signal: AbortSignal;
  /** What is left of the time this call may take. */
  waitLeftMs: () => number;
}

function textResult(fields: ToolFields, isError: boolean) {
  return { content: [{ type: "text" as const, text: JSON.stringify(fields) }], ...(isError ? { isError: true } : {}) };
}

function errorFields(error: unknown): ToolFields {
  if (error instanceof ColabToolError) {
    return { status: "error", ...failureFields(error) };
  }
  if (error instanceof LocalFileError) return { status: "error", code: error.code, message: error.message };
  // An unforeseen text can hold a path or an address, so only the log of this process gets it.
  console.error(error);
  return { status: "error", code: "unexpected", message: "The OpenCodex Colab server failed. Try again, and tell the user if it stays." };
}

/** Explicit stdio host only: importing this module starts no proxy, timer or listener. */
export async function serveColabMcp(options: ColabMcpOptions = {}): Promise<void> {
  const waitMs = options.waitMs ?? colabMcpWaitMs();
  /** Gives this agent sessions of its own on a runtime that another agent uses too. */
  const client = randomUUID();
  /** The runtime this agent ran code on, started or uploaded to last. */
  let lastRuntime: string | undefined;
  /** When that run, start or upload began, by the clock of this computer, which the proxy shares. */
  let lastBegan = 0;
  let lastOrder: number | undefined;
  // Older proxies have no startOrder. Only a later direct call can break an unranked tie.
  let issued = 0;
  let lastIssued = 0;
  const transfers = new Transfers();
  const closing = new AbortController();
  const pending = new Set<Promise<unknown>>();
  const closed = Promise.withResolvers<void>();
  const stop = (): void => {
    closing.abort();
    closed.resolve();
  };
  const server = new McpServer({ name: "opencodex-colab", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  async function clientRoots(signal: AbortSignal): Promise<string[]> {
    if (!server.server.getClientCapabilities()?.roots) return [];
    // A client that does not answer offers none; the working directory is checked instead.
    const answer = await server.server.listRoots(undefined, { signal, timeout: ROOTS_TIMEOUT_MS }).catch(() => null);
    return answer?.roots.map(root => root.uri) ?? [];
  }

  /** Resolve projects afresh on every call. Asking the client for roots can take time,
   * so check access afterwards, before touching any project file or directory. */
  async function allowedFolders(send: SendToColab, signal: AbortSignal): Promise<AllowedFolders> {
    const { getConfigDir } = await import("../config/config-dir");
    const roots = options.roots ?? [];
    const offered = roots.length > 0 ? [] : await clientRoots(signal);
    signal.throwIfAborted();
    const response = await send("/api/colab?accessOnly=1", { method: "GET", signal, timeoutMs: SHORT_REQUEST_MS });
    // Older proxies return a complete status here. Never assume a missing decision means yes.
    const status = await response.json().catch(() => null) as { agentAccess?: boolean; signIn?: { state?: string } } | null;
    if (status?.agentAccess === false) throw new ColabToolError("agent_access_off", "The user has turned off Google Colab for agents.");
    if (status?.agentAccess !== true || (status.signIn !== undefined && status.signIn?.state !== "signed_in")) {
      throw new ColabToolError("access_unverified", "OpenCodex could not confirm file access. Check colab_status before trying again.");
    }
    signal.throwIfAborted();
    return resolveAllowedFolders({ roots, clientRoots: offered, cwd: process.cwd(), openCodexHome: getConfigDir() });
  }

  async function runJob(send: SendToColab, path: string, body: ToolFields, call: ToolCall): Promise<{ job: SentJob; fields: ToolFields }> {
    const wait = call.waitLeftMs();
    const response = await send(path, { method: "POST", json: { ...body, waitMs: wait }, signal: call.signal, timeoutMs: wait + ANSWER_MARGIN_MS });
    try {
      const job = await response.json() as SentJob;
      if (!job?.jobId || !["in_progress", "done", "failed", "cancelled"].includes(job.status)) throw new Error();
      return { job, fields: jobFields(job) };
    } catch {
      // A successful header is no receipt: the stream, timeout or JSON parser can fail after submission.
      throw new ColabToolError("no_answer", `OpenCodex did not return a complete job result. ${MAY_RUN}`);
    }
  }

  /**
   * Answers can get lost or arrive in another order, and `colab_job` can show any job. So the job of
   * this agent that began last counts, whichever answer names it. One whose runtime is gone names none.
   */
  function remember(job: SentJob, request?: number): string | undefined {
    const used = job.runtime?.id;
    const { startedAt, startOrder } = job;
    const laterInTick = startedAt === lastBegan && (startOrder !== undefined && lastOrder !== undefined
      ? startOrder > lastOrder
      : request !== undefined && request > lastIssued);
    if (used !== undefined && job.client === client && startedAt !== undefined
        && (lastRuntime === undefined || startedAt > lastBegan || laterInTick)) {
      [lastRuntime, lastBegan, lastOrder] = [used, startedAt, startOrder];
      // A recovered job has no local call number and cannot claim an in-flight upload's turn.
      if (request !== undefined) lastIssued = Math.max(lastIssued, request);
    }
    return used;
  }

  function tool<Shape extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: Shape,
    annotations: ToolAnnotations,
    run: (input: z.infer<z.ZodObject<Shape>>, call: ToolCall) => Promise<ToolFields>,
  ): void {
    const handle = async (input: z.infer<z.ZodObject<Shape>>, extra: { signal: AbortSignal }): Promise<ReturnType<typeof textResult>> => {
      const startedAt = performance.now();
      const signal = AbortSignal.any([extra.signal, closing.signal]);
      const work = run(input, { signal, waitLeftMs: () => Math.max(0, Math.floor(waitMs - (performance.now() - startedAt))) });
      pending.add(work);
      try {
        const fields = await work;
        return textResult(fields, fields.status === "failed");
      } catch (error) {
        return textResult(signal.aborted ? { status: "error", code: "call_ended", message: `The call was ended. ${MAY_RUN}` } : errorFields(error), true);
      } finally {
        pending.delete(work);
      }
    };
    server.registerTool(name, { description, inputSchema: inputSchema as z.ZodRawShape, annotations }, async (input, extra) => {
      const progressToken = extra._meta?.progressToken;
      if (progressToken === undefined) return handle(input as z.infer<z.ZodObject<Shape>>, extra);
      let progress = 0;
      const timer = setInterval(() => {
        progress += 1;
        // A client that went away needs no progress.
        extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress, message: "Google Colab is working..." } }).catch(() => undefined);
      }, options.progressIntervalMs ?? PROGRESS_INTERVAL_MS);
      try {
        return await handle(input as z.infer<z.ZodObject<Shape>>, extra);
      } finally {
        clearInterval(timer);
      }
    });
  }

  tool("colab_status",
    "What Google Colab offers now: the plan, the hardware this account may use, what costs more, your runtimes and running jobs. Call it first, and to find a job or runtime again.",
    {},
    { readOnlyHint: true, openWorldHint: true },
    async (_input, { signal }) => {
      const send = await openColabProxy(options);
      const response = await send("/api/colab", { method: "GET", signal, timeoutMs: SHORT_REQUEST_MS });
      return statusFields(await response.json() as ColabStatus, transfers.running(), client);
    });

  tool("colab_run",
    "Run Python on a Colab machine: long tests and builds, big data, OCR, transcription, model runs, anything that needs a GPU or more memory than this PC has; no need to ask first. Without runtime it uses an idle one that fits, or starts one. Variables, packages and files stay for your next run. Use !command or %pip for shell work. Never put login data, tokens or passwords in the code.",
    {
      code: z.string().min(1).max(MAX_CODE_CHARS).optional().describe("Python to run. Give either code or code_file."),
      code_file: localPath.optional().describe("Local Python file whose text is run."),
      runtime: runtime.optional().describe("A runtime from colab_status. Default: an idle one that fits, or a new one."),
      session: z.string().min(1).max(63).optional().describe("Name of a Python session. The same name shares variables, another one runs in parallel. Default: your own."),
      accelerator: accelerator("Default: whatever idle runtime there is, also a GPU, or a new CPU one. Give CPU to keep the code off a GPU."),
      high_memory: highMemory,
      idle_minutes: idleMinutes.describe(`${idleMinutes.description} When another agent has used the runtime too, this only makes the time longer, unless you name the runtime.`),
      release_after: z.boolean().optional().describe("Stop the runtime when the code has ended, for one-off work. Its files are lost. Google refuses new runtimes for some minutes after several starts, so keep one for several runs. One that another agent uses too is neither taken nor stopped unless you name it."),
      job_minutes: z.number().int().min(1).optional().describe("Cancel the code after this many minutes. Default: no limit."),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (input, call) => {
      if ((input.code === undefined) === (input.code_file === undefined)) throw new ColabToolError("invalid_arguments", "Give either code or code_file.");
      const request = ++issued;
      const send = await openColabProxy(options);
      const code = input.code ?? await readCodeFile(input.code_file!, await allowedFolders(send, call.signal));
      const { job, fields } = await runJob(send, "/api/colab/run", {
        code, client, runtime: input.runtime, session: input.session, accelerator: input.accelerator, highMemory: input.high_memory,
        idleMinutes: input.idle_minutes, releaseAfter: input.release_after, jobMinutes: input.job_minutes,
      }, call);
      const before = lastRuntime;
      const used = remember(job, request);
      const moved = used !== undefined && before !== undefined && used !== before && input.runtime === undefined;
      return moved ? { ...fields, runtime_changed: "This is another runtime than the one you used last, because that one is gone, busy, different hardware or, for release_after, shared with another agent. Its variables, packages and files are not here." } : fields;
    });

  tool("colab_job",
    "Continue an unfinished job or transfer: wait for its result, or cancel it, which keeps the variables of the session. Pass the next_call_arguments of the last answer. A job keeps running until it ends or you cancel it, also when nobody waits.",
    {
      job_id: z.string().min(1).max(200),
      action: z.enum(["wait", "cancel"]).optional().describe("Default wait."),
      after_elapsed_ms: z.number().min(0).optional().describe("From next_call_arguments."),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async ({ job_id: jobId, action = "wait" }, call) => {
      if (Transfers.owns(jobId)) {
        if (action === "cancel") transfers.cancel(jobId);
        return transfers.wait(jobId, call.waitLeftMs(), call.signal);
      }
      const { job, fields } = await runJob(await openColabProxy(options), `/api/colab/jobs/${encodeURIComponent(jobId)}`, { action }, call);
      remember(job);
      return fields;
    });

  tool("colab_start_runtime",
    "Start a machine to keep for several steps, for example to upload files before running code. Choose the hardware freely from colab_status. Your next colab_run uses it; name it there and in uploads to be sure. colab_run starts one by itself, so one-off code does not need this.",
    { accelerator: accelerator("Default CPU."), high_memory: highMemory, idle_minutes: idleMinutes },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (input, call) => {
      const request = ++issued;
      const { job, fields } = await runJob(await openColabProxy(options), "/api/colab/runtimes",
        { client, accelerator: input.accelerator, highMemory: input.high_memory, idleMinutes: input.idle_minutes }, call);
      remember(job, request);
      return fields;
    });

  tool("colab_upload",
    "Copy a local file from the project folder to a runtime. Pack a folder into one archive first. Do not send login data, tokens or passwords.",
    {
      path: localPath.describe("Local file."),
      remote_path: remotePath.optional().describe("Path on the runtime; a relative one starts at /content. Default: the file's name."),
      runtime,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (input, call) => {
      const request = ++issued;
      const send = await openColabProxy(options);
      const allowed = await allowedFolders(send, call.signal);
      const id = await startUpload(transfers, send, { path: input.path, remotePath: input.remote_path, runtime: input.runtime, client }, allowed);
      if (request > lastIssued) [lastRuntime, lastBegan, lastOrder, lastIssued] = [input.runtime, Date.now(), undefined, request];
      return transfers.wait(id, call.waitLeftMs(), call.signal);
    });

  tool("colab_download",
    "Copy a file from a runtime into the project folder. Files on a runtime are gone when it stops, so fetch results before that.",
    {
      remote_path: remotePath.describe("Path on the runtime; a relative one starts at /content."),
      path: localPath.describe("Local file, or an existing folder to keep the name."),
      runtime,
      overwrite: z.boolean().optional().describe("Replace an existing local file. Default false."),
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (input, call) => {
      const send = await openColabProxy(options);
      const allowed = await allowedFolders(send, call.signal);
      const id = await startDownload(transfers, send, { remotePath: input.remote_path, path: input.path, runtime: input.runtime, overwrite: input.overwrite === true, client }, allowed);
      return transfers.wait(id, call.waitLeftMs(), call.signal);
    });

  tool("colab_stop_runtime",
    "Stop a runtime you no longer need, so that it stops using the plan's units. Its files, packages and running jobs are lost, also those of another agent, which colab_status shows. Works only for runtimes OpenCodex created in the account now in use.",
    { runtime },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    async (input, { signal }) => {
      const send = await openColabProxy(options);
      await send(`/api/colab/agent/runtimes/${encodeURIComponent(input.runtime)}`, { method: "DELETE", signal, timeoutMs: SHORT_REQUEST_MS });
      return { status: "done", runtime: input.runtime, stopped: true };
    });

  server.server.onclose = stop;
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
  try {
    await server.connect(new StdioServerTransport());
    await closed.promise;
  } finally {
    stop();
    await transfers.close();
    await Promise.allSettled([...pending]);
    await server.close();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    process.stdin.removeListener("end", stop);
    process.stdin.removeListener("close", stop);
  }
}
