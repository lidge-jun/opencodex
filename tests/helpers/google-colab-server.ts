/**
 * A pretend Google Colab behind `ColabFixture`: runtimes and operations (REST), sessions and code
 * (MCP), and the address of a runtime's files. Time is a fake clock, so no test really waits.
 *
 * Like Google it starts code once per session and execution ID until the result was sent, and
 * records what it was told. What was seen of the real service on 2026-12-24 is built in: a call is
 * cut after 300 s with an HTML page and HTTP 502 while the code goes on, a failed tool call is one
 * sentence without a code, and `runsPerMinute` turns on the request limit for code.
 * Every token it hands out contains the marker word.
 */
import { expect, spyOn } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { ColabClock } from "../../src/colab/clock";
import type { JobView } from "../../src/colab/jobs";
import { createColabService, setColabServiceForTests, type ColabService } from "../../src/colab/service";
import { importColabClient } from "../../src/colab/state";
import type { ColabRuntimesOptions } from "../../src/colab/runtimes";
import { saveConfig } from "../../src/config";
import { listAccounts } from "../../src/oauth/store";
import { colabLedgerPath } from "../../src/lib/colab-ledger-path";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { clientFile, ColabFixture, googleError, MARKER } from "./google-colab-fixture";
import { ManagementRequest } from "./management-auth";

export const MINUTE = 60_000;
const API = "https://colaboratory.googleapis.com/v1beta/";
const MCP = "https://colaboratory.googleapis.com/mcp";

/** Let everything that needs no time finish. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 40; turn += 1) await new Promise(resolve => setImmediate(resolve));
}

export class FakeClock implements ColabClock {
  #now = Date.parse("2026-12-24T00:00:00Z");
  #sleepers: { due: number; wake: () => void }[] = [];
  now = (): number => this.#now;

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      if (signal?.aborted) return resolve();
      const sleeper = { due: this.#now + ms, wake: () => {
        this.#sleepers = this.#sleepers.filter(other => other !== sleeper);
        resolve();
      } };
      this.#sleepers.push(sleeper);
      signal?.addEventListener("abort", sleeper.wake, { once: true });
    });
  }

  /** Let `ms` pass, wake everyone in order and let their work finish before the next one. */
  async advance(ms: number): Promise<void> {
    const end = this.#now + ms;
    for (;;) {
      await settle();
      const next = this.#sleepers.filter(sleeper => sleeper.due <= end).sort((a, b) => a.due - b.due)[0];
      if (!next) break;
      this.#now = Math.max(this.#now, next.due);
      next.wake();
    }
    this.#now = end;
  }

  /** The computer sleeps for `ms`: whoever should have woken up meanwhile does so once, at the end. */
  async jump(ms: number): Promise<void> {
    this.#now += ms;
    await this.advance(0);
  }
}

export interface FakeRuntime {
  id: string;
  spec: Record<string, string>;
  token: string;
  origin: string;
  files: Map<string, Buffer>;
  folders: Set<string>;
  sessions: Set<string>;
  /** The saved account that made it. Google tells every other one that it does not exist. */
  owner?: string;
}

export interface ExecuteCall {
  session: string;
  executionId: string;
  code: string;
  /** 1 for the first call with this session and execution ID. */
  attempt: number;
  signal: AbortSignal;
}

interface McpMessage {
  id?: number;
  method: string;
  params?: { name?: string; arguments?: Record<string, never>; requestId?: number };
}

const encoder = new TextEncoder();
const event = (message: unknown): string => `event: message\ndata: ${JSON.stringify(message)}\n\n`;

/** An event stream that sends `text` and then ends, breaks, or stays open until the caller leaves. */
export function stream(text: string, then: "end" | "break" | "stay", signal?: AbortSignal): Response {
  let sent = text === "";
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      // An error drops what nobody has read yet, so it comes with the next read.
      if (!sent) {
        sent = true;
        return controller.enqueue(encoder.encode(text));
      }
      if (then === "end") controller.close();
      if (then === "break") controller.error(new Error(`socket closed ${MARKER}`));
      if (then === "stay") signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** What Google writes for a status, which its tools do not name. */
const SENTENCES = {
  ABORTED: "The operation was aborted.",
  DEADLINE_EXCEEDED: "Deadline expired before operation could complete.",
  FAILED_PRECONDITION: "Precondition check failed.",
  INTERNAL: "Internal error encountered.",
  NOT_FOUND: "Requested entity was not found.",
  RESOURCE_EXHAUSTED: "Quota exceeded for quota metric 'Execute Code requests' and limit 'Execute Code requests per minute per user' of service 'colaboratory.googleapis.com' for consumer 'project_number:123456789012'.",
  UNAVAILABLE: "The service is currently unavailable.",
} as const;

const failedTool = (text: string) => ({ isError: true, content: [{ type: "text", text: `${text} ${MARKER}` }] });

/** A failed tool call: one sentence and nothing else. */
export const toolFailure = (status: keyof typeof SENTENCES): Response =>
  stream(event({ jsonrpc: "2.0", id: 0, result: failedTool(SENTENCES[status]) }), "end");

/** A tool call over the request limit. Nothing ran. */
const quotaRefusal = (): Response => Response.json(failedTool(SENTENCES.RESOURCE_EXHAUSTED), { status: 429 });

/** How a creation is refused, whatever the reason is. */
export const creationRefusal = (): Response => googleError(400, { status: "FAILED_PRECONDITION", message: `${SENTENCES.FAILED_PRECONDITION} ${MARKER}` });

/** What a server between Google's service and the caller sends, for example when a call takes too long. */
export const htmlPage = (status: number): Response =>
  new Response(`<!DOCTYPE html><title>Error ${status}</title><p>${MARKER}`, { status, headers: { "content-type": "text/html; charset=UTF-8" } });

export class FakeColab<Clock extends ColabClock = FakeClock> {
  readonly runtimes = new Map<string, FakeRuntime>();
  /** Every request, as "METHOD path" for REST and as the tool name for MCP. */
  readonly requests: string[] = [];
  readonly creations: { runtimeId: string; requestId: string }[] = [];
  /** Code that really started, in order. */
  readonly started: { session: string; code: string }[] = [];
  readonly executions: { session: string; executionId: string }[] = [];
  /** Tool calls Google was told to cancel. */
  readonly cancelled: ExecuteCall[] = [];
  readonly fileRequests: { url: string; method: string; token: string | null; redirect: string | undefined; body?: Record<string, unknown>; range?: string | null }[] = [];
  /** Replaces the answer to a creation. Undefined creates the runtime at once. */
  onCreate?: (id: string, attempt: number) => Response | undefined | Promise<Response | undefined>;
  /** Replaces the answer to any other REST request. */
  onRest?: (method: string, path: string) => Response | undefined;
  /** Runs code once per start, however often it is asked for. The variables belong to its session. */
  python: (code: string, variables: Map<string, string>) => Record<string, unknown> | Promise<Record<string, unknown>> = code => ({ stdout: `ran ${code}\n` });
  /** How long a call may stay open, and what ends it then. The code goes on. */
  callLimit = { ms: 5 * MINUTE, answer: () => htmlPage(502) };
  /** So many runs at once, and as many more during each minute. */
  runsPerMinute = Infinity;
  /** Runs left now, and when that was counted. */
  #runs = { left: Infinity, at: 0 };
  /** Replaces the answer to a call to run code. Undefined sends what `python` returned. */
  onExecute?: (call: ExecuteCall) => Response | undefined | Promise<Response | undefined>;
  /** Replaces the answer to any other tool. */
  onTool?: (name: string) => Response | undefined;
  onFile?: (url: URL, method: string) => Response | undefined;
  #tokens = 0;
  #calls = new Map<number, ExecuteCall>();
  /** Code that started and whose result was not sent, by session and execution ID. */
  #running = new Map<string, Promise<Record<string, unknown>>>();
  /** The answers that hold a result. Sending one ends the execution ID. */
  readonly #results = new WeakSet<Response>();
  readonly #variables = new Map<string, Map<string, string>>();

  constructor(readonly google: ColabFixture, readonly clock: Clock) {
    google.intercept = (url, init) => this.#answer(url, init);
  }

  addRuntime(id: string, spec = { variant: "VARIANT_CPU", accelerator: "NONE", shape: "SHAPE_STANDARD" }): FakeRuntime {
    const runtime: FakeRuntime = {
      id, spec, token: "", origin: `https://${id}.runtime.colab-fake.invalid`, files: new Map(), folders: new Set(["/content"]), sessions: new Set(),
    };
    this.runtimes.set(id, runtime);
    return runtime;
  }

  /** The result of an execution. Once it is sent, the same execution ID would run the code again. */
  result(call: ExecuteCall, fields: Record<string, unknown> = {}): Response {
    const structuredContent = { executionCount: 1, session: call.session, executionId: call.executionId, stdout: `ran ${call.code}\n`, stderr: "", ...fields };
    const response = stream(event({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 0, progress: 1 } })
      + event({ jsonrpc: "2.0", id: 0, result: { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent } }), "end");
    this.#results.add(response);
    return response;
  }

  /** The limit fills up again steadily, as Google's does. */
  #mayRun(): boolean {
    if (this.runsPerMinute === Infinity) return true;
    const now = this.clock.now();
    const left = Math.min(this.runsPerMinute, this.#runs.left + (now - this.#runs.at) / MINUTE * this.runsPerMinute);
    this.#runs = { left: left >= 1 ? left - 1 : left, at: now };
    return left >= 1;
  }

  async #answer(url: URL, init: RequestInit): Promise<Response | undefined> {
    const signal = init.signal ?? new AbortController().signal;
    const authorization = new Headers(init.headers).get("authorization");
    const account = listAccounts("google-colab").find(({ credential }) => authorization === `Bearer ${credential.access}`)?.id;
    const work = url.href.startsWith(API) ? this.#rest(url.href.slice(API.length), init, account)
      : url.href === MCP ? this.#mcp(JSON.parse(String(init.body)) as McpMessage, signal, account)
        : url.host.endsWith(".runtime.colab-fake.invalid") ? this.#file(url, init) : undefined;
    if (!work) return undefined;
    // Like fetch(), a request ends when its caller leaves.
    return Promise.race([work, new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
  }

  #visible(id: string, account: string | undefined): FakeRuntime | undefined {
    const runtime = this.runtimes.get(id);
    return runtime?.owner === undefined || runtime.owner === account ? runtime : undefined;
  }

  async #rest(path: string, init: RequestInit, account?: string): Promise<Response> {
    const method = init.method ?? "GET";
    this.requests.push(`${method} ${path.split("?")[0]}`);
    const id = /^runtimes\/([^/?]+)$/.exec(path)?.[1];
    if (method === "POST" && path.startsWith("runtimes?")) {
      const query = new URLSearchParams(path.slice("runtimes?".length));
      const runtimeId = query.get("runtimeId")!;
      this.creations.push({ runtimeId, requestId: query.get("requestId")! });
      const special = await this.onCreate?.(runtimeId, this.creations.length);
      if (special) return special;
      const { runtimeSpec } = JSON.parse(String(init.body)) as { runtimeSpec: { variant: string; accelerator: string; shape: string } };
      if (!this.runtimes.has(runtimeId)) this.addRuntime(runtimeId, runtimeSpec).owner = account;
      return Response.json({ name: "operations/create-1", done: true, response: this.#describe(this.runtimes.get(runtimeId)!) });
    }
    const special = this.onRest?.(method, path);
    if (special) return special;
    const runtime = id && this.#visible(id, account);
    if (id && !runtime) return googleError(404, { status: "NOT_FOUND" });
    if (method === "DELETE") return this.runtimes.delete(id!) ? Response.json({}) : googleError(404, { status: "NOT_FOUND" });
    if (runtime) return Response.json(this.#describe(runtime));
    if (path === "runtimes") return Response.json({ runtimes: [...this.runtimes.keys()].flatMap(key => this.#visible(key, account) ?? []).map(visible => this.#describe(visible)) });
    if (path === "subscription") return Response.json({ name: "subscription", tier: "SUBSCRIPTION_TIER_PRO" });
    const spec = (variant: string, accelerator: string, shape: string, eligible = true) => ({ key: { variant, accelerator, shape }, eligible });
    return Response.json({ runtimeSpecs: [
      spec("VARIANT_CPU", "NONE", "SHAPE_STANDARD"), spec("VARIANT_CPU", "NONE", "SHAPE_HIGHMEM"),
      spec("VARIANT_GPU", "T4", "SHAPE_STANDARD"), spec("VARIANT_GPU", "A100", "SHAPE_HIGHMEM", false),
      spec("VARIANT_TPU", "V6E1", "SHAPE_HIGHMEM"),
    ] });
  }

  /** Every description carries a new token for the files, as Google's does. */
  #describe(runtime: FakeRuntime): Record<string, unknown> {
    runtime.token = `FAKE-PROXY-${this.#tokens += 1}-MARKER`;
    return {
      name: `runtimes/${runtime.id}`, runtimeSpec: runtime.spec, version: "2026-12",
      connectionInfo: { url: runtime.origin, token: runtime.token, expireTime: new Date(this.clock.now() + 60 * MINUTE).toISOString() },
    };
  }

  async #mcp(message: McpMessage, signal: AbortSignal, account?: string): Promise<Response> {
    const answer = (result: unknown): Response => stream(event({ jsonrpc: "2.0", id: message.id, result }), "end");
    if (message.method === "initialize") {
      return answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    }
    if (message.method === "notifications/cancelled") {
      const call = this.#calls.get(message.params!.requestId!)!;
      this.cancelled.push(call);
      this.#running.delete(`${call.session} ${call.executionId}`);
    }
    if (message.id === undefined) return new Response(null, { status: 202 });
    const { name, arguments: args = {} } = message.params!;
    this.requests.push(name!);
    const special = this.onTool?.(name!);
    if (special) return special;
    const target = String(args.session ?? args.name ?? args.parent).split("/");
    const runtime = this.#visible(target[1]!, account);
    if (!runtime) return toolFailure("NOT_FOUND");
    if (name === "list_sessions") return answer({ content: [], structuredContent: { sessions: [...runtime.sessions].map(session => ({ name: `runtimes/${runtime.id}/sessions/${session}` })) } });
    if (name === "delete_session") {
      runtime.sessions.delete(target[3]!);
      this.#variables.delete(String(args.name));
      return answer({ content: [], structuredContent: {} });
    }
    const { session, executionId, code } = args as unknown as ExecuteCall;
    this.executions.push({ session, executionId });
    const call: ExecuteCall = {
      session, executionId, code, signal, attempt: this.executions.filter(other => other.session === session && other.executionId === executionId).length,
    };
    if (!this.#mayRun()) return quotaRefusal();
    this.#calls.set(message.id, call);
    runtime.sessions.add(target[3]!);
    const key = `${session} ${executionId}`;
    let output = this.#running.get(key);
    if (!output) {
      this.started.push({ session, code });
      const variables = this.#variables.get(session) ?? new Map<string, string>();
      this.#variables.set(session, variables);
      output = Promise.resolve(this.python(code, variables));
      this.#running.set(key, output);
    }
    const over = new AbortController();
    try {
      const response = await Promise.race([
        (async () => await this.onExecute?.(call) ?? this.result(call, await output))(),
        this.clock.sleep(this.callLimit.ms, over.signal, true).then(() => this.callLimit.answer()),
      ]);
      if (this.#results.has(response) && !signal.aborted) this.#running.delete(key);
      return response;
    } finally {
      over.abort();
    }
  }

  async #file(url: URL, init: RequestInit): Promise<Response> {
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const token = headers.get("X-Colab-Runtime-Proxy-Token");
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    this.fileRequests.push({ url: url.href, method, token, redirect: init.redirect, body, range: headers.get("range") });
    const special = this.onFile?.(url, method);
    if (special) return special;
    const runtime = [...this.runtimes.values()].find(candidate => candidate.origin === url.origin);
    if (!runtime || token !== runtime.token) return htmlPage(404);
    const [, service, encoded] = /^\/(files|api\/contents)(\/.*)$/.exec(url.pathname)!;
    const path = encoded!.split("/").map(decodeURIComponent).join("/");
    if (service === "api/contents") {
      if (method === "DELETE") return new Response(null, { status: runtime.files.delete(path) || runtime.folders.delete(path) ? 204 : 404 });
      if (method === "PATCH") {
        const target = `/${body!.path}`;
        if (runtime.files.has(target) || runtime.folders.has(target)) return Response.json({ message: `File already exists ${MARKER}` }, { status: 409 });
        runtime.files.set(target, runtime.files.get(path)!);
        runtime.files.delete(path);
        return Response.json({ path: body!.path });
      }
      if (body!.type === "directory") runtime.folders.add(path);
      else {
        if (!runtime.folders.has(path.slice(0, path.lastIndexOf("/")))) return Response.json({ message: `No such file or directory ${MARKER}` }, { status: 500 });
        const bytes = Buffer.from(String(body!.content), "base64");
        const before = body!.chunk === undefined || body!.chunk === 1 ? Buffer.alloc(0) : runtime.files.get(path)!;
        runtime.files.set(path, Buffer.concat([before, bytes]));
      }
      return Response.json({ path }, { status: 201 });
    }
    const file = runtime.files.get(path);
    if (!file) return htmlPage(404);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(headers.get("range") ?? "")!;
    if (Number(from) >= file.length) return new Response(null, { status: 416, headers: { "content-range": `bytes */${file.length}` } });
    const part = file.subarray(Number(from), Number(to) + 1);
    return new Response(new Uint8Array(part), { status: 206, headers: { "content-range": `bytes ${from}-${Number(from) + part.length - 1}/${file.length}` } });
  }
}

type Answer<T = Record<string, unknown>> = { status: number; body: T };

/** A signed-in OpenCodex in a temporary home, with the pretend Colab and the real management routes. */
export class ColabHarness {
  readonly google = new ColabFixture();
  readonly clock = new FakeClock();
  readonly colab = new FakeColab(this.google, this.clock);
  service!: ColabService;
  #processes = 0;
  readonly #logged: string[] = [];
  readonly #spies = (["log", "warn", "error", "info", "debug"] as const).map(method =>
    spyOn(console, method).mockImplementation((...parts: unknown[]) => { this.#logged.push(parts.map(String).join(" ")); }));
  readonly #config: OcxConfig = {
    port: 10100, defaultProvider: "openai", openaiProviderTierVersion: 2,
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } },
  };

  static async create(): Promise<ColabHarness> {
    const harness = new ColabHarness();
    saveConfig(harness.#config);
    importColabClient(clientFile());
    await harness.google.signIn();
    harness.restart();
    return harness;
  }

  /** Go on as a new process with the same home. The first is number 1. The ones before are gone unless `ownerGone` says otherwise. */
  restart(options: Partial<ColabRuntimesOptions> = {}): ColabService {
    this.service = createColabService({ clock: this.clock, owner: { pid: this.#processes += 1 }, ownerGone: () => true, ...options });
    setColabServiceForTests(this.service);
    return this.service;
  }

  get logs(): string {
    return this.#logged.join("\n");
  }

  get ledger(): { runtimes: { id: string; confirmed: boolean }[] } {
    return existsSync(colabLedgerPath()) ? JSON.parse(readFileSync(colabLedgerPath(), "utf8")) : { runtimes: [] };
  }

  /** One management request, whose answer must not contain any made-up credential. */
  async raw(method: string, path: string, init: { json?: unknown; bytes?: Uint8Array; signal?: AbortSignal } = {}): Promise<Response> {
    const body = init.json === undefined ? init.bytes as Uint8Array<ArrayBuffer> | undefined : new TextEncoder().encode(JSON.stringify(init.json));
    const request = new ManagementRequest(`http://localhost${path}`, {
      method, signal: init.signal,
      // The length is what a real client names, and what the management server looks at first.
      ...(body ? { headers: { "content-type": init.bytes ? "application/octet-stream" : "application/json", "content-length": String(body.byteLength) }, body } : {}),
    });
    const response = (await handleManagementAPI(request, new URL(request.url), this.#config, {}, "admin-token"))!;
    expect(await response.clone().text()).not.toContain(MARKER);
    expect(JSON.stringify([...response.headers])).not.toContain(MARKER);
    return response;
  }

  async call<T = Record<string, unknown>>(method: string, path: string, json?: unknown): Promise<Answer<T>> {
    const response = await this.raw(method, path, { json });
    return { status: response.status, body: await response.json() as T };
  }

  /** Ask for a job and let everything happen that needs no time. */
  async job(path: "run" | "runtimes", body: Record<string, unknown> = {}): Promise<JobView> {
    const answer = await this.call<JobView>("POST", `/api/colab/${path}`, { waitMs: 0, ...(path === "run" ? { client: "client-a", code: "1+1" } : {}), ...body });
    expect(answer.body).toMatchObject({ jobId: expect.any(String) });
    await settle();
    return this.follow(answer.body.jobId);
  }

  async follow(jobId: string, body: Record<string, unknown> = {}): Promise<JobView> {
    return (await this.call<JobView>("POST", `/api/colab/jobs/${jobId}`, { waitMs: 0, ...body })).body;
  }

  /** Start a runtime and return its ID. */
  async ready(body: Record<string, unknown> = {}): Promise<string> {
    const started = await this.job("runtimes", body);
    expect(started).toMatchObject({ status: "done", runtime: { state: "ready" } });
    return started.runtime!.id;
  }

  async dispose(): Promise<void> {
    for (const spy of this.#spies) spy.mockRestore();
    const written = this.logs + JSON.stringify(this.ledger);
    setColabServiceForTests(undefined);
    await this.google.dispose();
    expect(written).not.toContain(MARKER);
  }
}
