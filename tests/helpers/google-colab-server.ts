/**
 * A pretend Google Colab behind `ColabFixture`: runtimes and operations (REST), and the address of a
 * runtime with its files, sessions and Python processes (`colab-kernels.ts`). Time is a fake clock,
 * so no test really waits. Every token it hands out contains the marker word.
 */
import { expect, spyOn } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { ColabClock } from "../../src/colab/clock";
import type { JobView } from "../../src/colab/jobs";
import { createColabService, setColabServiceForTests, type ColabService } from "../../src/colab/service";
import { importColabClient, updateColabSettings } from "../../src/colab/state";
import type { ColabRuntimesOptions } from "../../src/colab/runtimes";
import { saveConfig } from "../../src/config";
import { listAccounts } from "../../src/oauth/store";
import { colabLedgerPath } from "../../src/lib/colab-ledger-path";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { FakeKernel, type Python } from "./colab-kernels";
import { clientFile, ColabFixture, googleError, MARKER } from "./google-colab-fixture";
import { ManagementRequest } from "./management-auth";
import type { AcceptSocket, SocketRequest } from "./pretend-socket";

export const MINUTE = 60_000;
const API = "https://colaboratory.googleapis.com/v1beta/";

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
  /** Open sessions with their kernel, by path. */
  sessions: Map<string, FakeKernel>;
  /** The saved account that made it. Google tells every other one that it does not exist. */
  owner?: string;
}

/** How a creation is refused, whatever the reason is. */
export const creationRefusal = (): Response => googleError(400, { status: "FAILED_PRECONDITION", message: `Precondition check failed. ${MARKER}` });

/** What a server between the runtime and the caller sends, also for a token it does not know. */
const htmlPage = (status: number): Response =>
  new Response(`<!DOCTYPE html><title>Error ${status}</title><p>${MARKER}`, { status, headers: { "content-type": "text/html; charset=UTF-8" } });

export class FakeColab<Clock extends ColabClock = FakeClock> {
  readonly runtimes = new Map<string, FakeRuntime>();
  /** Every request to Google's API, as "METHOD path". */
  readonly requests: string[] = [];
  readonly creations: { runtimeId: string; requestId: string }[] = [];
  /** Code that really started, in order, with the path of its session. */
  readonly started: { session: string; code: string }[] = [];
  /** Every kernel a session was opened with. */
  readonly kernels: FakeKernel[] = [];
  /** Every request to the address of a runtime. */
  readonly fileRequests: { url: string; method: string; token: string | null; redirect: string | undefined; body?: Record<string, unknown>; range?: string | null }[] = [];
  /** Replaces the answer to a creation. Undefined creates the runtime at once. */
  onCreate?: (id: string, attempt: number) => Response | undefined | Promise<Response | undefined>;
  /** Replaces the answer to any other REST request. */
  onRest?: (method: string, path: string) => Response | Promise<Response> | undefined;
  /** Runs code once per start. The variables belong to its session. */
  python: Python = code => ({ stdout: `ran ${code}\n` });
  /** Replaces the answer to a request to a runtime's address. */
  onFile?: (url: URL, method: string) => Response | undefined;
  /** Whether a runtime takes a new WebSocket. */
  onSocket: () => boolean = () => true;
  #tokens = 0;

  constructor(readonly google: ColabFixture, readonly clock: Clock) {
    google.intercept = (url, init) => this.#answer(url, init);
    google.acceptSocket = request => this.#socket(request);
  }

  addRuntime(id: string, spec = { variant: "VARIANT_CPU", accelerator: "NONE", shape: "SHAPE_STANDARD" }): FakeRuntime {
    const runtime: FakeRuntime = {
      id, spec, token: "", origin: `https://${id}.runtime.colab-fake.invalid`, files: new Map(), folders: new Set(["/content"]), sessions: new Map(),
    };
    this.runtimes.set(id, runtime);
    return runtime;
  }

  /** The kernel of the only session, or of the last one. */
  get kernel(): FakeKernel {
    return this.kernels.at(-1)!;
  }

  async #answer(url: URL, init: RequestInit): Promise<Response | undefined> {
    const signal = init.signal ?? new AbortController().signal;
    const authorization = new Headers(init.headers).get("authorization");
    const account = listAccounts("google-colab").find(({ credential }) => authorization === `Bearer ${credential.access}`)?.id;
    const work = url.href.startsWith(API) ? this.#rest(url.href.slice(API.length), init, account)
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
    if (method === "DELETE") {
      if (!runtime) return googleError(404, { status: "NOT_FOUND" });
      this.runtimes.delete(id!);
      for (const kernel of runtime.sessions.values()) kernel.end();
      return Response.json({});
    }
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
    if (/^\/api\/(?:sessions|kernels)/.test(url.pathname)) return this.#jupyter(runtime, `${method} ${url.pathname}`, body);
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

  #jupyter(runtime: FakeRuntime, request: string, body?: Record<string, unknown>): Response {
    if (request === "POST /api/sessions") {
      const path = String(body!.path);
      const kernel = runtime.sessions.get(path) ?? new FakeKernel(path, () => this.python, code => { this.started.push({ session: path, code }); });
      if (!runtime.sessions.has(path)) this.kernels.push(kernel);
      runtime.sessions.set(path, kernel);
      return Response.json({ id: `session-${path}`, path, name: body!.name, type: body!.type, kernel: { id: kernel.id, name: "python3", execution_state: kernel.state } }, { status: 201 });
    }
    const [, method, id, action] = /^(\w+) \/api\/kernels\/([^/]+)(\/interrupt)?$/.exec(request)!;
    const [path, kernel] = [...runtime.sessions].find(([, candidate]) => candidate.id === id) ?? [];
    if (!kernel) return Response.json({ message: `Kernel does not exist: ${MARKER}`, reason: null }, { status: 404 });
    if (method === "GET") return Response.json({ id, name: "python3", execution_state: kernel.state });
    if (action) kernel.interrupt();
    else {
      runtime.sessions.delete(path!);
      kernel.end();
    }
    return new Response(null, { status: 204 });
  }

  #socket({ url, headers }: SocketRequest): AcceptSocket | null {
    const runtime = [...this.runtimes.values()].find(({ origin }) => new URL(origin).host === url.host);
    const id = /^\/api\/kernels\/([^/]+)\/channels$/.exec(url.pathname)?.[1];
    const kernel = [...runtime?.sessions.values() ?? []].find(candidate => candidate.id === id);
    if (url.protocol !== "wss:" || !kernel || headers.get("X-Colab-Runtime-Proxy-Token") !== runtime!.token || !this.onSocket()) return null;
    return kernel.accept(url.searchParams.get("session_id")!);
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
    updateColabSettings({ agentAccess: true });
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
  async raw(method: string, path: string, init: { principal?: "gui-session" | "admin-token"; json?: unknown; bytes?: Uint8Array; signal?: AbortSignal; continuation?: string | null; publication?: string | null } = {}): Promise<Response> {
    const body = init.json === undefined ? init.bytes as Uint8Array<ArrayBuffer> | undefined : new TextEncoder().encode(JSON.stringify(init.json));
    const request = new ManagementRequest(`http://localhost${path}`, {
      method, signal: init.signal,
      // The length is what a real client names, and what the management server looks at first.
      headers: {
        ...(body ? { "content-type": init.bytes ? "application/octet-stream" : "application/json", "content-length": String(body.byteLength) } : {}),
        ...(init.continuation ? { "x-ocx-colab-next": init.continuation } : {}),
        ...(init.publication ? { "x-ocx-colab-publish": init.publication } : {}),
      },
      ...(body ? { body } : {}),
    });
    const response = (await handleManagementAPI(request, new URL(request.url), this.#config, {}, init.principal ?? "admin-token"))!;
    expect(await response.clone().text()).not.toContain(MARKER);
    expect(JSON.stringify([...response.headers])).not.toContain(MARKER);
    return response;
  }

  async call<T = Record<string, unknown>>(method: string, path: string, json?: unknown): Promise<Answer<T>> {
    // Tests drive operator controls through a dashboard session. Raw tool requests
    // and the agent stop route keep the management-token boundary.
    const operator = path === "/api/colab" || path === "/api/colab/settings" || (method === "DELETE" && path.startsWith("/api/colab/runtimes/"))
      || (method === "GET" && path === "/api/oauth/accounts?provider=google-colab") || path === "/api/oauth/accounts/active" || path.startsWith("/api/oauth/logout?provider=")
      || (method === "DELETE" && path.startsWith("/api/oauth/accounts?provider=") && path.includes("&id="));
    const response = await this.raw(method, path, { json, principal: operator ? "gui-session" : "admin-token" });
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
