/**
 * `POST /api/system/self-check`: can this process still carry one request from routing to the last
 * stream chunk, and did it start from the user's own config and state?
 *
 * The update controller (`src/update/boot-probation.mjs`) asks this before it keeps a new version. A
 * proxy can answer `/healthz` while its request path hangs, or while it serves default settings with no
 * provider in them.
 *
 * The request runs through the real `handleResponses`: routing, request preparation, transport, the
 * openai-chat adapter and the Responses stream. Only the provider is replaced, by an executor in this
 * process. The config it runs with is built here and holds that one provider, so no provider, sidecar,
 * fallback or credential of the user can be reached, whatever the user has configured.
 */
import { configSource } from "../../config/rebase-provenance";
import { markBodyNonPersistable } from "../../responses/state/body-policy";
import { heldHomeIdOf } from "../../runtime/home-lease";
import { stateManifestAtStartup } from "../../state/manifest";
import type { RequestExecutionBudget } from "../../lib/request-execution-budget";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { createInProcessSendBudget } from "../inference/context";
import type { RequestLogContext } from "../request-log";
import { runtimeHealth } from "../runtime-capabilities";
import { isDraining, isShutdownDraining } from "../lifecycle";
import type { ManagementContext } from "./context";
import { inspectHome } from "./state-inspection-job";

export const SYSTEM_SELF_CHECK_SCHEMA = 1;
const DEADLINE_MS = 10_000;
const MAX_STREAM_BYTES = 64 * 1024;
const PROVIDER = "ocx-self-check";
const MODEL = "probe";
const REPLY = "ready";
/** Never dialled: the executor below answers for it. */
const BASE_URL = "http://127.0.0.1:9/ocx-self-check/v1";

type SelfCheckFailure = "timeout" | "http_status" | "unexpected_send" | "incomplete_stream" | "internal";
export type SelfCheckPipeline =
  | { ok: true; events: number; durationMs: number }
  | { ok: false; code: SelfCheckFailure; status?: number; durationMs: number };

type Pipeline = (req: Request, config: OcxConfig, logCtx: RequestLogContext, options: {
  abortSignal: AbortSignal; onRequestBodyParsed: (body: unknown) => void; sendBudget: RequestExecutionBudget;
}) => Promise<Response>;

function providerReply(): Response {
  const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({
    id: "chatcmpl-self-check", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`;
  const chunks = [chunk({ role: "assistant", content: REPLY }, null), chunk({}, "stop"), "data: [DONE]\n\n"];
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next === undefined) controller.close();
      else controller.enqueue(encoder.encode(next));
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

/** Number of events when the stream holds the whole reply, then the completed terminal, then the end marker. */
function completedEventCount(stream: string): number | null {
  const data = stream.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6));
  if (data.pop() !== "[DONE]") return null;
  const events = data.map(line => JSON.parse(line) as { type?: string; delta?: string; response?: { status?: string } });
  const text = events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join("");
  const last = events.at(-1);
  return text === REPLY && last?.type === "response.completed" && last.response?.status === "completed" ? events.length : null;
}

async function readStream(response: Response): Promise<string> {
  if (!response.body) return "";
  const decoder = new TextDecoder();
  let text = "", bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_STREAM_BYTES) return "";
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

interface SelfCheckDeps {
  /** Test seams. */
  pipeline?: Pipeline;
  deadlineMs?: number;
}

/** One request through the Responses pipeline. `onWork` receives the work itself, which never rejects. */
export async function runSelfCheckPipeline(deps: SelfCheckDeps & { onWork?: (work: Promise<unknown>) => void } = {}): Promise<SelfCheckPipeline> {
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  const fail = (code: SelfCheckFailure, status?: number): SelfCheckPipeline =>
    ({ ok: false, code, ...(status === undefined ? {} : { status }), durationMs: durationMs() });
  let sends = 0, unexpected = false;
  const executor = (async (input: Parameters<typeof globalThis.fetch>[0]) => {
    sends += 1;
    if (sends === 1 && (input instanceof Request ? input.url : String(input)) === `${BASE_URL}/chat/completions`) return providerReply();
    unexpected = true;
    throw new Error("The self-check allows one send to its own provider");
  }) as typeof globalThis.fetch;
  const provider: OcxProviderConfig & { fetch: typeof globalThis.fetch } = {
    adapter: "openai-chat", baseUrl: BASE_URL, authMode: "key", keyOptional: true, allowPrivateNetwork: true,
    models: [MODEL], liveModels: false, fetch: executor,
  };
  const config: OcxConfig = { port: 0, defaultProvider: PROVIDER, providers: { [PROVIDER]: provider } };
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<SelfCheckPipeline>(resolve => {
    timer = setTimeout(() => { resolve(fail("timeout")); abort.abort(new Error("self-check deadline")); }, deps.deadlineMs ?? DEADLINE_MS);
  });
  const run = async (): Promise<SelfCheckPipeline> => {
    const pipeline: Pipeline = deps.pipeline ?? (await import("../responses/core")).handleResponses;
    const request = new Request("http://127.0.0.1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" }, signal: abort.signal,
      body: JSON.stringify({ model: `${PROVIDER}/${MODEL}`, input: "ping", stream: true, store: false }),
    });
    const response = await pipeline(request, config, { model: MODEL, provider: PROVIDER }, {
      abortSignal: abort.signal,
      // Session Inspector and the continuation cache keep nothing of a request no client sent.
      onRequestBodyParsed: markBodyNonPersistable,
      // The user's spend limits and ledger are not asked, and get no row of it.
      sendBudget: createInProcessSendBudget(),
    });
    const stream = await readStream(response);
    if (response.status !== 200) return fail("http_status", response.status);
    if (unexpected || sends !== 1) return fail("unexpected_send");
    const events = completedEventCount(stream);
    return events === null ? fail("incomplete_stream") : { ok: true, events, durationMs: durationMs() };
  };
  try {
    // A hung pipeline may ignore the abort, so the answer never waits for it.
    const work = run().catch(() => fail("internal"));
    deps.onWork?.(work);
    return await Promise.race([work, deadline]);
  } finally { clearTimeout(timer); }
}

/** The answer callers share, and the work behind it, which can outlive the answer when it hangs. */
let shared: Promise<SelfCheckPipeline> | undefined;
let unfinished: Promise<unknown> | undefined;

/** One pipeline run at a time. While a timed-out run is still stuck, the answer stays "timeout" and nothing new starts. */
export function sharedSelfCheck(deps: SelfCheckDeps = {}): Promise<SelfCheckPipeline> {
  if (shared) return shared;
  if (unfinished) return Promise.resolve({ ok: false, code: "timeout", durationMs: 0 });
  const answer = runSelfCheckPipeline({ ...deps, onWork: work => {
    unfinished = work;
    void work.finally(() => { unfinished = undefined; });
  } }).finally(() => { shared = undefined; });
  return shared = answer;
}

export async function handleSystemSelfCheckRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, version, principal } = ctx;
  if (!(url.pathname === "/api/system/self-check" && req.method === "POST")) return null;
  // A credential limited to one other action does not cover this one.
  if (principal !== "admin-token" && principal !== "gui-session") {
    return jsonResponse({ error: "The self-check requires management authentication.", code: "self_check_forbidden" }, 403, req, config);
  }
  const [pipeline, home] = await Promise.all([sharedSelfCheck(), inspectHome()]);
  const response = jsonResponse({
    schema: SYSTEM_SELF_CHECK_SCHEMA, ok: pipeline.ok, pid: process.pid, version, buildSha: runtimeHealth.buildSha,
    engine: runtimeHealth.engine, homeId: heldHomeIdOf(home?.folder.realPath ?? "") ?? home?.folder.manifestHomeId ?? null,
    config: { source: configSource(config) ?? "unknown", ...(home?.config ?? { onDisk: "unknown" }) },
    // Only the updater knows whether the version before wrote a manifest, so it judges a new one.
    // Without an answer in time there are no lists, which proves nothing.
    state: { ok: home !== undefined && home.stores.unreadable.length + home.stores.unproven.length === 0, ...home?.stores, manifestCreated: stateManifestAtStartup() === "missing" }, pipeline,
    // New requests are refused in this time, this one included. A shutdown is not taken back.
    draining: isDraining(), stopping: isShutdownDraining(),
  }, pipeline.ok ? 200 : 503, req, config);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
