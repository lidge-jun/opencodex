import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { saveConfig } from "../../src/config";
import { clearKeyCooldowns, forgetApiKeyRotationCursor } from "../../src/providers/key-failover";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleResponses } from "../../src/server/responses";
import { providerFetch, sendWithConnectionPolicy } from "../../src/server/responses/fetch-helpers";
import {
  NANOGPT_AUTO_COMPRESSION_MIN_BYTES, prepareNanoGptRequestBody, setUpstreamRequestCompressionForTests,
} from "../../src/server/responses/request-compression";
import { runWithSendAdmission } from "../../src/server/responses/send-admission";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeCompactionFixture } from "../helpers/compaction-routing-fixtures";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

// The registry fixes the address and protocol of its own "nanogpt" entry. A custom name can change both.
const NAME = "nano-fixture";
const HOST = "https://nano-gpt.com/api/v1";
const URL_CHAT = HOST + "/chat/completions";
const KEYS = ["fixture-key-alpha", "fixture-key-beta"];
const LARGE = "a".repeat(NANOGPT_AUTO_COMPRESSION_MIN_BYTES);
const ROUTES = ["Responses to Chat", "native Responses", "native Chat"] as const;
const realFetch = globalThis.fetch;
const gzip = (body: string) => gzipSync(body, { level: 1 });
let home: string;
let previousHome: string | undefined;
let releaseOwner: () => void;
let seen: { key: string | null; url: string; encoding: string | null; body: string }[];

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-nanogpt-gzip-"));
  process.env.OPENCODEX_HOME = home;
  releaseOwner = acquireOwnedSpendHome();
  seen = [];
  clearKeyCooldowns(); forgetApiKeyRotationCursor();
  globalThis.fetch = (async (input, init) => {
    const headers = new Headers(init?.headers);
    const encoding = headers.get("content-encoding");
    const bytes = Buffer.from(init?.body as Uint8Array);
    seen.push({ key: headers.get("authorization"), url: String(input), encoding, body: (encoding ? gunzipSync(bytes) : bytes).toString("utf8") });
    return String(input).endsWith("/responses")
      ? Response.json({ id: "resp_fixture", object: "response", status: "completed", output: [] })
      : Response.json({ id: "chatcmpl-fixture", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "fixture reply" }, finish_reason: "stop" }] });
  }) as typeof fetch;
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  setUpstreamRequestCompressionForTests({ compressor: null, backgroundGzip: null, gzipTimeoutMs: null });
  releaseOwner();
  clearKeyCooldowns(); forgetApiKeyRotationCursor();
  await removeCompactionFixture(home);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
});

function fixture(route: typeof ROUTES[number]): { config: OcxConfig; provider: OcxProviderConfig } {
  const config = { port: 0, defaultProvider: NAME, providers: { [NAME]: {
    adapter: route === "native Responses" ? "openai-responses" : "openai-chat", baseUrl: HOST, authMode: "key",
    apiKey: KEYS[0], apiKeySelectionRevision: "saved-revision",
    apiKeyPool: KEYS.map((key, index) => ({ id: "k" + (index + 1), key, addedAt: index + 1 })),
  } } } as OcxConfig;
  saveConfig(config);
  return { config, provider: config.providers[NAME]! };
}

function start(route: typeof ROUTES[number], config: OcxConfig, signal: AbortSignal): Promise<Response> {
  const chat = route === "native Chat";
  const req = new Request("http://localhost/v1/" + (chat ? "chat/completions" : "responses"), {
    method: "POST", headers: { "content-type": "application/json" }, signal,
    body: JSON.stringify({ model: NAME + "/test", stream: false, ...(chat ? { messages: [{ role: "user", content: LARGE }] } : { input: LARGE, store: false }) }),
  });
  return (chat ? handleChatCompletions : handleResponses)(req, config, { model: "", provider: "" });
}

/** Holds every compression open until the test releases it. */
function holdGzip() {
  const jobs: { body: string; release: () => void; fail: () => void }[] = [];
  setUpstreamRequestCompressionForTests({ backgroundGzip: body => {
    const gate = Promise.withResolvers<Uint8Array>();
    jobs.push({ body, release: () => gate.resolve(gzip(body)), fail: () => gate.reject(new Error("codec")) });
    return gate.promise;
  } });
  const started = async (count: number) => {
    const deadline = Date.now() + 5_000;
    while (jobs.length < count) {
      if (Date.now() >= deadline) throw new Error("only " + jobs.length + " of " + count + " compressions started");
      await Bun.sleep(1);
    }
  };
  return { jobs, started };
}

describe.each(ROUTES)("a change while a large NanoGPT body is compressed (%s)", route => {
  const path = route === "native Responses" ? "/responses" : "/chat/completions";
  async function changedDuringGzip(change: (provider: OcxProviderConfig) => void): Promise<Response> {
    const { config, provider } = fixture(route);
    const gzips = holdGzip();
    const pending = start(route, config, AbortSignal.timeout(20_000));
    await gzips.started(1);
    expect(seen).toEqual([]);
    change(provider);
    gzips.jobs[0]!.release();
    return pending;
  }

  test("nothing changed: one compressed send with the selected key", async () => {
    expect((await changedDuringGzip(() => {})).status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ key: "Bearer " + KEYS[0], encoding: "gzip", url: HOST + path });
    expect(seen[0]!.body).toContain(LARGE);
  });

  test("a failed compression sends the body uncompressed and does not compress it again", async () => {
    const { config } = fixture(route);
    const gzips = holdGzip();
    let synchronousRuns = 0;
    setUpstreamRequestCompressionForTests({ compressor: () => { synchronousRuns++; throw new Error("unexpected"); } });
    const pending = start(route, config, AbortSignal.timeout(20_000));
    await gzips.started(1);
    gzips.jobs[0]!.fail();
    expect((await pending).status).toBe(200);
    expect(seen.map(send => [send.encoding, send.body.includes(LARGE)])).toEqual([[null, true]]);
    expect(synchronousRuns).toBe(0);
  });

  test("a rotated key is sent instead of the old one", async () => {
    const response = await changedDuringGzip(provider => {
      provider.apiKey = KEYS[1]; provider.apiKeySelectionRevision = "rotated";
    });
    expect(response.status).toBe(200);
    expect(seen.map(send => [send.key, send.encoding])).toEqual([["Bearer " + KEYS[1], "gzip"]]);
    expect(seen[0]!.body).toContain(LARGE);
  });

  test("a changed destination is used instead of the old one", async () => {
    const response = await changedDuringGzip(provider => { provider.baseUrl = "https://api.nano-gpt.com/api/v1"; });
    expect(response.status).toBe(200);
    expect(seen.map(send => [send.url, send.encoding])).toEqual([["https://api.nano-gpt.com/api/v1" + path, "gzip"]]);
  });

  test("a removed key refuses the request", async () => {
    const response = await changedDuringGzip(provider => { delete provider.apiKey; provider.apiKeyPool = []; });
    expect(response.ok).toBe(false);
    expect(seen).toEqual([]);
  });

  test("a held account refuses the request", async () => {
    const response = await changedDuringGzip(provider => { for (const entry of provider.apiKeyPool!) entry.disabled = true; });
    expect(response.ok).toBe(false);
    expect(seen).toEqual([]);
  });

  test("a withdrawn admission refuses the request", async () => {
    let admitted = true;
    const { response, refused } = await runWithSendAdmission(
      () => admitted ? undefined : new Response("withdrawn", { status: 403 }),
      () => changedDuringGzip(() => { admitted = false; }),
    );
    expect({ status: response.status, refused }).toEqual({ status: 403, refused: true });
    expect(seen).toEqual([]);
  });

  test("a cancelled client gets its answer before the compression ends", async () => {
    const { config } = fixture(route);
    const gzips = holdGzip();
    const client = new AbortController();
    const pending = start(route, config, client.signal);
    await gzips.started(1);
    client.abort();
    expect((await pending).status).toBe(499);
    gzips.jobs[0]!.release();
    await Bun.sleep(5);
    expect(seen).toEqual([]);
  });
});

describe("the order of one attempt", () => {
  const provider = { adapter: "openai-chat", baseUrl: HOST } as OcxProviderConfig;
  const init = (body = LARGE, signal?: AbortSignal): RequestInit => ({ method: "POST", body, signal });

  test("compression, then the check, then the send, with nothing awaited after the check", async () => {
    const events: string[] = [];
    setUpstreamRequestCompressionForTests({ backgroundGzip: async body => { events.push("gzip"); return gzip(body); } });
    const executor = ((_input, _init) => { events.push("send"); return Promise.resolve(new Response("ok")); }) as typeof fetch;
    await providerFetch(Object.assign({ ...provider }, { fetch: executor }), undefined, {
      beforeDispatch: () => { events.push("check"); queueMicrotask(() => events.push("next microtask")); },
    })(URL_CHAT, init());
    expect(events).toEqual(["gzip", "check", "send", "next microtask"]);
  });

  test("a check that fails after the compression stops the send", async () => {
    const gzips = holdGzip();
    let revoked = false;
    const pending = providerFetch(provider, undefined, {
      beforeDispatch: () => { if (revoked) throw new Error("revoked"); },
    })(URL_CHAT, init());
    const settled = pending.then(() => "sent", (error: Error) => error.message);
    await gzips.started(1);
    revoked = true;
    gzips.jobs[0]!.release();
    expect(await settled).toBe("revoked");
    expect(seen).toEqual([]);
  });

  test("the bytes are used once, and never for a different body", async () => {
    let backgroundRuns = 0;
    setUpstreamRequestCompressionForTests({ backgroundGzip: async body => { backgroundRuns++; return gzip(body); } });
    const other = "b".repeat(NANOGPT_AUTO_COMPRESSION_MIN_BYTES);
    await providerFetch(provider, undefined, { dispatchOverride: async (input, sent, execute) => {
      await sendWithConnectionPolicy(execute, input, { ...sent, body: other });
      await sendWithConnectionPolicy(execute, input, sent);
      return sendWithConnectionPolicy(execute, input, { ...sent, body: "small" });
    } })(URL_CHAT, init());
    expect(backgroundRuns).toBe(1);
    expect(seen.map(send => [send.encoding, send.body[0], send.body.length])).toEqual([
      ["gzip", "b", other.length], ["gzip", "a", LARGE.length], [null, "s", 5],
    ]);
    const prepared = (await prepareNanoGptRequestBody(URL_CHAT, LARGE, new Headers()))!;
    expect(prepared.take(other)).toBeUndefined();
    expect(prepared.take(LARGE)?.encoding).toBe("gzip");
    expect(prepared.take(LARGE)).toBeUndefined();
  });

  test("other sends do not wait at all", () => {
    expect(prepareNanoGptRequestBody(URL_CHAT, "small", new Headers())).toBeUndefined();
    expect(prepareNanoGptRequestBody("https://gateway.example/v1/chat/completions", LARGE, new Headers())).toBeUndefined();
  });
});

describe("places for background compression", () => {
  const prepare = (mark: string, signal?: AbortSignal) =>
    prepareNanoGptRequestBody(URL_CHAT, mark + LARGE, new Headers(), signal)!;
  const marks = (gzips: ReturnType<typeof holdGzip>) => gzips.jobs.map(job => job.body[0]).join("");

  test("two run at a time and the others follow in order", async () => {
    const gzips = holdGzip();
    const all = ["1", "2", "3", "4"].map(mark => prepare(mark));
    await gzips.started(2);
    await Bun.sleep(5);
    expect(marks(gzips)).toBe("12");
    gzips.jobs[1]!.release();
    await gzips.started(3);
    expect(marks(gzips)).toBe("123");
    gzips.jobs[0]!.release();
    await gzips.started(4);
    expect(marks(gzips)).toBe("1234");
    gzips.jobs[2]!.release(); gzips.jobs[3]!.release();
    await Promise.all(all);
  });

  test("a cancelled request leaves the queue, and a cancelled job gives its place back when it ends", async () => {
    const gzips = holdGzip();
    const waiting = new AbortController(), running = new AbortController();
    const outcome = (work: Promise<unknown>) => work.then(() => "ready", (error: Error) => error.message);
    const first = outcome(prepare("1", running.signal)), second = prepare("2");
    const third = outcome(prepare("3", waiting.signal)), fourth = prepare("4"), fifth = prepare("5");
    await gzips.started(2);
    waiting.abort(new Error("left the queue"));
    running.abort(new Error("left while running"));
    expect(await Promise.all([first, third])).toEqual(["left while running", "left the queue"]);
    await Bun.sleep(5);
    expect(marks(gzips)).toBe("12");
    gzips.jobs[0]!.release();
    await gzips.started(3);
    gzips.jobs[1]!.release();
    await gzips.started(4);
    expect(marks(gzips)).toBe("1245");
    gzips.jobs[2]!.release(); gzips.jobs[3]!.release();
    await Promise.all([second, fourth, fifth]);
  });

  test("a failing codec gives its place back and leaves the body uncompressed", async () => {
    const gzips = holdGzip();
    const failing = prepare("1"), second = prepare("2"), third = prepare("3");
    await gzips.started(2);
    gzips.jobs[0]!.fail();
    await gzips.started(3);
    gzips.jobs[1]!.release(); gzips.jobs[2]!.release();
    expect((await failing).take("1" + LARGE)).toBeNull();
    expect((await second).take("2" + LARGE)?.encoding).toBe("gzip");
    expect((await third).take("3" + LARGE)?.encoding).toBe("gzip");
  });

  test("an overdue codec keeps its place until it ends, and nobody waits when every place is overdue", async () => {
    const gzips = holdGzip();
    setUpstreamRequestCompressionForTests({ gzipTimeoutMs: 50 });
    const first = prepare("1"), second = prepare("2"), queued = prepare("3");
    // The two jobs and the request behind them all go on without compression.
    for (const [mark, work] of [["1", first], ["2", second], ["3", queued]] as const) expect((await work).take(mark + LARGE)).toBeNull();
    expect((await prepare("4")).take("4" + LARGE)).toBeNull();
    expect(marks(gzips)).toBe("12");

    // One late job ends, with a result nobody uses. Its place works again, but only that one.
    setUpstreamRequestCompressionForTests({ gzipTimeoutMs: null });
    gzips.jobs[0]!.release();
    await Bun.sleep(5);
    const fifth = prepare("5"), sixth = prepare("6");
    await gzips.started(3);
    await Bun.sleep(5);
    expect(marks(gzips)).toBe("125");
    gzips.jobs[1]!.fail();
    await gzips.started(4);
    expect(marks(gzips)).toBe("1256");
    gzips.jobs[2]!.release(); gzips.jobs[3]!.release();
    expect((await fifth).take("5" + LARGE)?.encoding).toBe("gzip");
    expect((await sixth).take("6" + LARGE)?.encoding).toBe("gzip");
  });
});
