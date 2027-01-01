import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevinAdapter } from "../../src/adapters/devin";
import { parseCatalogBuffer, setCachedCatalogForTests } from "../../src/adapters/devin/cloud-direct/catalog";
import { encodeMessage, encodeString, encodeVarintField, iterFields } from "../../src/adapters/devin/cloud-direct/wire";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import type { IncomingMeta } from "../../src/adapters/base";
import { saveCredential } from "../../src/oauth/store";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  buildGetChatMessageRequestForTests,
  devinCacheIdentity,
  invalidateSessionIdentity,
} from "../../src/adapters/devin/cloud-direct/chat";

function buildRequest(overrides: Record<string, unknown> = {}): Buffer {
  return buildGetChatMessageRequestForTests({
    apiKey: "k",
    modelUid: "swe-2-high",
    messages: [{ role: "user", content: "hi" }],
    cascadeId: "cascade-1",
    sessionId: "session-1",
    requestId: 1n,
    triggerId: "trigger-1",
    ...overrides,
  } as never);
}

describe("prompt cache options on the wire", () => {
  // Reusing a session id is only half of prompt caching. Without this field the
  // server creates no cache entry and every turn re-reads the whole prefix.
  // Bytes: tag (13<<3)|2 = 0x6a, length 0x02, inner field 1 varint 1 = 08 01.
  const EXPECTED = Buffer.from([0x6a, 0x02, 0x08, 0x01]);

  test("the request carries PromptCacheOptions{EPHEMERAL}", () => {
    expect(buildRequest().includes(EXPECTED)).toBe(true);
  });

  test("it is sent even when the turn has no tools", () => {
    // CLIProxyAPIPlus appends it outside its tools gate, and the native client
    // caches the system prefix regardless of whether tools were declared.
    expect(buildRequest({ tools: [] }).includes(EXPECTED)).toBe(true);
    expect(buildRequest({ tools: undefined }).includes(EXPECTED)).toBe(true);
  });

  test("exactly one cache-options field is emitted", () => {
    const buf = buildRequest();
    let count = 0;
    for (let i = 0; i + EXPECTED.length <= buf.length; i += 1) {
      if (buf.subarray(i, i + EXPECTED.length).equals(EXPECTED)) count += 1;
    }
    expect(count).toBe(1);
  });
});

describe("trajectory reference on the wire", () => {
  function trajectoryOf(buf: Buffer): string {
    const reference = [...iterFields(buf)].find(field => field.num === 15)!.value as Buffer;
    return ([...iterFields(reference)].find(field => field.num === 1)!.value as Buffer).toString();
  }

  test("a supplied trajectory id is sent as #15.1", () => {
    expect(trajectoryOf(buildRequest({ trajectoryId: "trajectory-1" }))).toBe("trajectory-1");
  });

  test("without one, every request mints its own", () => {
    expect(trajectoryOf(buildRequest())).not.toBe(trajectoryOf(buildRequest()));
  });
});

describe("devin cache identity", () => {
  test("the raw credential never becomes the cache key", () => {
    const apiKey = "devin-secret-token-value";
    const identity = devinCacheIdentity(apiKey, "https://server.example");
    expect(identity).not.toContain(apiKey);
    expect(identity).toMatch(/^[0-9a-f]{16}$/);
  });

  test("identity separates accounts and hosts", () => {
    const a = devinCacheIdentity("key-a", "https://h1");
    const b = devinCacheIdentity("key-b", "https://h1");
    const c = devinCacheIdentity("key-a", "https://h2");
    expect(new Set([a, b, c]).size).toBe(3);
  });

  test("the same credential and host is stable across calls", () => {
    expect(devinCacheIdentity("key", "https://h")).toBe(devinCacheIdentity("key", "https://h"));
  });

  test("the host boundary cannot be forged by a crafted credential", () => {
    // The parts are joined with a separator that cannot appear in either half,
    // so "h" + key and host + "\x1fh" must not collide.
    expect(devinCacheIdentity("b", "a")).not.toBe(devinCacheIdentity("", "a\x1fb"));
  });
});

describe("session invalidation is scoped to one account", () => {
  test("invalidating an unknown identity is harmless", () => {
    expect(() => invalidateSessionIdentity(devinCacheIdentity("nobody", "https://h"))).not.toThrow();
  });

  test("the unsafe global clear is gone from the module surface", async () => {
    // A per-provider logout calling a global clear() would strip the session and
    // cascade of every other account mid-turn, which is why nothing ever called it.
    const mod = await import("../../src/adapters/devin/cloud-direct/chat");
    expect("clearSessionIds" in mod).toBe(false);
    expect(typeof mod.invalidateSessionIdentity).toBe("function");
  });
});


describe("one catalog read serves the cached chat path", () => {
  const apiKey = "ocx-devin-context-fixture";
  const host = "https://server.codeium.com";
  const previousHome = process.env.OPENCODEX_HOME;
  const previousJwt = process.env.OPENCODEX_DEVIN_SEND_USER_JWT;
  const previousFetch = globalThis.fetch;
  let home = "";
  let requests: Buffer[] = [];
  let urls: string[] = [];

  function frame(body: Buffer, flags = 0): Buffer {
    const header = Buffer.alloc(5);
    header[0] = flags;
    header.writeUInt32BE(body.length, 1);
    return Buffer.concat([header, body]);
  }
  function fields(buf: Buffer) {
    return new Map([...iterFields(buf)].map(field => [field.num, field]));
  }
  function seed(rows: Array<{ uid: string; window?: number; disabled?: boolean }>): void {
    const buffer = Buffer.concat(rows.map(row => encodeMessage(1, Buffer.concat([
      encodeString(1, row.uid),
      encodeString(22, row.uid),
      ...(row.window === undefined ? [] : [encodeVarintField(18, row.window)]),
      encodeVarintField(4, row.disabled ? 1 : 0),
    ]))));
    setCachedCatalogForTests(parseCatalogBuffer(buffer, apiKey, host));
  }
  async function run(
    modelId = "swe-2-high",
    provider: Partial<OcxProviderConfig> = {},
    options: OcxParsedRequest["options"] = {},
    signal: AbortSignal = AbortSignal.timeout(3_000),
    headers = new Headers(),
    identity: Pick<OcxParsedRequest, "_clientThreadId" | "_codexOwnThreadId"> = {},
    meta: Pick<IncomingMeta, "sendBudget"> = {},
  ): Promise<AdapterEvent[]> {
    const adapter = createDevinAdapter({ adapter: "devin", apiKey, baseUrl: host, ...provider });
    const events: AdapterEvent[] = [];
    await adapter.runTurn!({
      modelId, stream: true,
      context: { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
      options: { maxOutputTokens: 64, ...options },
      ...identity,
    }, { headers, translatorBudget: createTranslatorBudget(), abortSignal: signal, ...meta },
    event => { events.push(event); });
    return events;
  }
  function expectWire(uid = "swe-2-high"): void {
    expect(requests).toHaveLength(1);
    const outer = fields(requests[0]!);
    const completion = fields(outer.get(8)!.value as Buffer);
    expect(completion.get(3)!.value).toBe(128_000n);
    expect(completion.get(2)!.value).toBe(64n);
    expect((outer.get(21)!.value as Buffer).toString()).toBe(uid);
    expect(outer.has(13)).toBe(true);
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-devin-context-"));
    process.env.OPENCODEX_HOME = home;
    delete process.env.OPENCODEX_DEVIN_SEND_USER_JWT;
    requests = [];
    urls = [];
    setCachedCatalogForTests(null);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (!url.endsWith("/GetChatMessage")) return new Response("unavailable", { status: 503 });
      const framed = Buffer.from(await (init!.body as Blob).arrayBuffer());
      expect(framed[0]).toBe(0);
      expect(framed.readUInt32BE(1)).toBe(framed.length - 5);
      requests.push(framed.subarray(5));
      return new Response(Buffer.concat([
        frame(Buffer.concat([encodeString(3, "ok"), encodeVarintField(5, 2)])),
        frame(Buffer.from("{}"), 2),
      ]), { headers: { "content-type": "application/connect+proto" } });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = previousFetch;
    setCachedCatalogForTests(null);
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (previousJwt === undefined) delete process.env.OPENCODEX_DEVIN_SEND_USER_JWT;
    else process.env.OPENCODEX_DEVIN_SEND_USER_JWT = previousJwt;
    invalidateSessionIdentity(devinCacheIdentity(apiKey, host));
    removeTreeWithRetry(home);
  });

  test.each([262_000, 1_000_000])("a seeded catalog (window %i) serves the turn without a refetch", async window => {
    seed([{ uid: "swe-2-high", window }]);
    const events = await run();
    expect(events.some(event => event.type === "error")).toBe(false);
    expect(events).toContainEqual({ type: "text_delta", text: "ok" });
    expect(events.at(-1)?.type).toBe("done");
    expectWire();
    expect(urls).toHaveLength(1); // Seeded metadata stays cached through preflight.
  });

  test.each(["gpt-5-6-sol-high", "gpt-5-6-sol-high-1m"])("sends the exact variant %s", async uid => {
    seed([
      { uid: "gpt-5-6-sol-high", window: 200_000 },
      { uid: "gpt-5-6-sol-high-1m", window: 1_000_000 },
    ]);
    await run(uid);
    expectWire(uid);
  });

  test("resolves the final effort UID rather than the originally requested variant", async () => {
    seed([{ uid: "swe-2-medium", window: 240_000 }, { uid: "swe-2-high", window: 262_000 }]);
    await run("devin/swe-2-high", {}, { reasoning: "medium" });
    expectWire("swe-2-medium");
  });

  test("a failed catalog lookup is not retried within the turn", async () => {
    // No seed: the mocked endpoint 503s, so every uncached catalog read issues
    // a fetch (the user_jwt mint runs first and fails). The turn must make
    // exactly one metadata attempt - runTurn hands the result to UID
    // resolution and to the chat pre-flight.
    const events = await run("gpt-5-6-sol");
    expect(events).toContainEqual({ type: "text_delta", text: "ok" });
    expect(urls.filter(url => !url.endsWith("/GetChatMessage"))).toHaveLength(1);
    expect(urls.filter(url => url.endsWith("/GetChatMessage"))).toHaveLength(1);
  });

  test.each([true, false])("retains disabled/unlisted preflight rejection (%p)", async disabled => {
    seed([{ uid: disabled ? "swe-2-high" : "other-high", window: 262_000, disabled }]);
    const events = await run();
    expect(events.some(event => event.type === "error")).toBe(true);
    expect(requests).toHaveLength(0);
  });

  function sentTrajectories(): string[] {
    return requests.map(request => {
      const reference = fields(request).get(15)!.value as Buffer;
      return (fields(reference).get(1)!.value as Buffer).toString();
    });
  }
  const conversation = (id: string) => new Headers({ session_id: id });

  test("a named conversation keeps one trajectory across request-scoped adapters", async () => {
    // A proxy builds a fresh adapter for every HTTP request; the wire id must survive it.
    seed([{ uid: "swe-2-high", window: 262_000 }]);
    await run("swe-2-high", {}, {}, undefined, conversation("conversation-a"));
    await run("swe-2-high", {}, {}, undefined, new Headers({ "x-session-affinity": "conversation-a" }));
    await run("swe-2-high", {}, {}, undefined, conversation("conversation-b"));
    const [first, second, other] = sentTrajectories();
    expect(second).toBe(first);
    expect(other).not.toBe(first);
  });

  test("unnamed turns still mint a trajectory per request", async () => {
    seed([{ uid: "swe-2-high", window: 262_000 }]);
    await run();
    await run();
    const [first, second] = sentTrajectories();
    expect(second).not.toBe(first);
  });

  test("an overlapping turn never shares the live trajectory of its conversation", async () => {
    seed([{ uid: "swe-2-high", window: 262_000 }]);
    const recorded = globalThis.fetch;
    let release!: () => void;
    let sent!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const firstSent = new Promise<"sent">(resolve => { sent = () => resolve("sent"); });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await recorded(input, init);
      if (String(input).endsWith("/GetChatMessage") && requests.length === 1) {
        sent();
        await held;
      }
      return response;
    }) as typeof fetch;
    const deadline = AbortSignal.timeout(3_000);
    const first = run("swe-2-high", {}, {}, deadline, conversation("conversation-c"));
    try {
      // A first turn that ends without sending would otherwise leave this test waiting.
      const ended = first.then(() => "ended" as const, () => "ended" as const);
      const timedOut = new Promise<"timeout">(resolve => deadline.addEventListener("abort", () => resolve("timeout"), { once: true }));
      expect(await Promise.race([firstSent, ended, timedOut])).toBe("sent");
      await run("swe-2-high", {}, {}, undefined, conversation("conversation-c"));
      await run("swe-2-high", {}, {}, undefined, conversation("conversation-c"));
    } finally {
      release();
      await first;
    }
    await run("swe-2-high", {}, {}, undefined, conversation("conversation-c"));
    const [live, overlapping, third, later] = sentTrajectories();
    expect(overlapping).not.toBe(live);
    expect(new Set([live, overlapping, third]).size).toBe(3);
    // Released once the turn ends, so the conversation keeps its trajectory.
    expect(later).toBe(live);
  });

  test("a failed turn still releases its conversation's trajectory", async () => {
    seed([{ uid: "swe-2-high", window: 262_000 }]);
    const recorded = globalThis.fetch;
    let failed = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await recorded(input, init);
      if (!failed && String(input).endsWith("/GetChatMessage")) {
        failed = true;
        return new Response("rejected", { status: 400 });
      }
      return response;
    }) as typeof fetch;
    const failedTurn = await run("swe-2-high", {}, {}, undefined, conversation("conversation-d"));
    expect(failedTurn.some(event => event.type === "error")).toBe(true);
    const nextTurn = await run("swe-2-high", {}, {}, undefined, conversation("conversation-d"));
    expect(nextTurn.some(event => event.type === "error")).toBe(false);
    const trajectories = sentTrajectories();
    expect(trajectories.at(-1)).toBe(trajectories[0]);
  });

  test("all session aliases share one named trajectory and own thread outranks them", async () => {
    seed([{ uid: "swe-2-high" }]);
    const name = crypto.randomUUID();
    for (const alias of ["session_id", "session-id", "x-session-affinity"]) {
      await run("swe-2-high", {}, {}, undefined, new Headers({ [alias]: name }));
    }
    await run("swe-2-high", {}, {}, undefined, new Headers({ "thread-id": "own-" + name, session_id: name }), { _clientThreadId: "parent-" + name });
    await run("swe-2-high", {}, {}, undefined, new Headers({ "thread-id": "own-" + name, "session-id": "other-" + name }));
    const [a, b, c, own, ownAgain] = sentTrajectories();
    expect([b, c]).toEqual([a, a]);
    expect(own).not.toBe(a);
    expect(ownAgain).toBe(own);
  });

  test("explicit sibling own threads never coalesce under a shared parent", async () => {
    seed([{ uid: "swe-2-high" }]);
    const parent = crypto.randomUUID();
    for (const own of ["child-a", "child-b", "child-a"]) {
      await run("swe-2-high", {}, {}, undefined, new Headers({ "thread-id": own + parent, "x-codex-parent-thread-id": parent }), { _clientThreadId: parent });
    }
    const [a, b, repeat] = sentTrajectories();
    expect(b).not.toBe(a);
    expect(repeat).toBe(a);
  });

  test("the same child under different supplied parents has separate wire UUIDs and repeat continuity", async () => {
    seed([{ uid: "swe-2-high" }]);
    const own = crypto.randomUUID();
    const parents = ["parent-a-" + own, "parent-b-" + own];
    for (const parent of [...parents, ...parents]) {
      const events = await run("swe-2-high", {}, {}, undefined,
        new Headers({ "thread-id": own, "x-codex-parent-thread-id": parent }), { _clientThreadId: parent });
      expect(events.some(event => event.type === "error")).toBe(false);
      expect(events.at(-1)?.type).toBe("done");
    }
    const [a, b, aRepeat, bRepeat] = sentTrajectories();
    expect(aRepeat).toBe(a);
    expect(bRepeat).toBe(b);
    expect(b, "different supplied parents must not collide on one wire UUID").not.toBe(a);
  });

  test("parent B retains its wire UUID across sequential turns while parent A holds the same child active", async () => {
    seed([{ uid: "swe-2-high" }]);
    const own = crypto.randomUUID();
    const aHeaders = new Headers({ "thread-id": own, "x-codex-parent-thread-id": "parent-a-" + own });
    const bHeaders = new Headers({ "thread-id": own, "x-codex-parent-thread-id": "parent-b-" + own });
    const recorded = globalThis.fetch;
    let release!: () => void;
    let sent!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const firstSent = new Promise<"sent">(resolve => { sent = () => resolve("sent"); });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await recorded(input, init);
      if (String(input).endsWith("/GetChatMessage") && requests.length === 1) {
        sent();
        await held;
      }
      return response;
    }) as typeof fetch;
    const deadline = AbortSignal.timeout(3_000);
    const first = run("swe-2-high", {}, {}, deadline, aHeaders);
    try {
      const ended = first.then(() => "ended" as const, () => "ended" as const);
      const timedOut = new Promise<"timeout">(resolve => deadline.addEventListener("abort", () => resolve("timeout"), { once: true }));
      expect(await Promise.race([firstSent, ended, timedOut])).toBe("sent");
      for (const headers of [bHeaders, bHeaders, aHeaders, aHeaders]) {
        const events = await run("swe-2-high", {}, {}, undefined, headers);
        expect(events.some(event => event.type === "error")).toBe(false);
        expect(events.at(-1)?.type).toBe("done");
      }
    } finally {
      release();
      try { expect((await first).at(-1)?.type).toBe("done"); }
      finally { globalThis.fetch = recorded; }
    }
    await run("swe-2-high", {}, {}, undefined, aHeaders);
    await run("swe-2-high", {}, {}, undefined, bHeaders);
    const [a, b1, b2, aOverlap1, aOverlap2, aLater, bLater] = sentTrajectories();
    expect(new Set([a, aOverlap1, aOverlap2]).size).toBe(3);
    expect(aLater).toBe(a);
    expect(b1).not.toBe(a);
    expect(b2, "parent B must retain its own UUID while parent A is active").toBe(b1);
    expect(bLater).toBe(b1);
  });

  test("internal own and header own select the same qualified trajectory and explicit own wins", async () => {
    seed([{ uid: "swe-2-high" }]);
    const own = crypto.randomUUID();
    const parent = "parent-" + own;
    await run("swe-2-high", {}, {}, undefined,
      new Headers({ "x-codex-parent-thread-id": " " + parent + " ", session_id: "session-a-" + own }),
      { _codexOwnThreadId: " " + own + " ", _clientThreadId: "parsed-other-" + own });
    await run("swe-2-high", {}, {}, undefined,
      new Headers({ "thread-id": " " + own + " ", "x-codex-parent-thread-id": parent, session_id: "session-b-" + own }));
    await run("swe-2-high", {}, {}, undefined,
      new Headers({ "thread-id": "explicit-" + own, "x-codex-parent-thread-id": parent }), { _codexOwnThreadId: own });
    await run("swe-2-high", {}, {}, undefined,
      new Headers({ "x-codex-parent-thread-id": parent }), { _codexOwnThreadId: "explicit-" + own });
    const [internal, header, explicit, explicitRepeat] = sentTrajectories();
    expect(header).toBe(internal);
    expect(explicit).not.toBe(internal);
    expect(explicitRepeat).toBe(explicit);
  });

  test.each(["session_id", "session-id", "x-session-affinity"])("session-only %s remains unqualified across changing parents", async alias => {
    seed([{ uid: "swe-2-high" }]);
    const name = crypto.randomUUID();
    for (const parent of [undefined, "parent-a-" + name, "parent-b-" + name, ""]) {
      const headers = new Headers({ [alias]: name });
      if (parent !== undefined) headers.set("x-codex-parent-thread-id", parent);
      const events = await run("swe-2-high", {}, {}, undefined, headers, { _clientThreadId: "parsed-" + parent });
      expect(events.at(-1)?.type).toBe("done");
    }
    const [first, ...repeats] = sentTrajectories();
    expect(repeats).toEqual([first, first, first]);
  });

  test("missing or blank parent leaves own identity standalone with own precedence", async () => {
    seed([{ uid: "swe-2-high" }]);
    const own = crypto.randomUUID();
    for (const parent of [undefined, "", " \t "]) {
      const headers = new Headers({ "thread-id": " " + own + " ", session_id: "session-" + own });
      if (parent !== undefined) headers.set("x-codex-parent-thread-id", parent);
      await run("swe-2-high", {}, {}, undefined, headers,
        { _codexOwnThreadId: "internal-other-" + own, _clientThreadId: "parsed-other-" + own });
    }
    await run("swe-2-high", {}, {}, undefined, new Headers(), { _codexOwnThreadId: own });
    const [first, ...repeats] = sentTrajectories();
    expect(repeats).toEqual([first, first, first]);
  });

  test.each(["", " \t "])("blank parent header %p suppresses direct parsed fallback at the adapter boundary", async parent => {
    // This is the adapter contract; ingress header materialization may omit blank values.
    seed([{ uid: "swe-2-high" }]);
    const headers = new Headers({ "x-codex-parent-thread-id": parent });
    const identity = { _clientThreadId: crypto.randomUUID() };
    for (let i = 0; i < 2; i++) {
      expect((await run("swe-2-high", {}, {}, undefined, headers, identity)).at(-1)?.type).toBe("done");
    }
    expect(sentTrajectories()[1]).not.toBe(sentTrajectories()[0]);
  });

  test("internal own identity survives headerless handoffs and outranks session aliases", async () => {
    seed([{ uid: "swe-2-high" }]);
    const own = crypto.randomUUID();
    await run("swe-2-high", {}, {}, undefined, new Headers({ session_id: "session-" + own }), { _codexOwnThreadId: own, _clientThreadId: "parent-" + own });
    await run("swe-2-high", {}, {}, undefined, new Headers({ "thread-id": own }));
    await run("swe-2-high", {}, {}, undefined, new Headers({ "thread-id": "explicit-" + own }), { _codexOwnThreadId: own });
    await run("swe-2-high", {}, {}, undefined, new Headers({ "x-codex-parent-thread-id": "parent-" + own }), { _codexOwnThreadId: own, _clientThreadId: "parent-" + own });
    await run("swe-2-high", {}, {}, undefined, new Headers({ "x-codex-parent-thread-id": "parent-" + own }), { _codexOwnThreadId: own, _clientThreadId: "parent-" + own });
    const [internal, header, explicit, handedOff, handedOffRepeat] = sentTrajectories();
    expect(header).toBe(internal);
    expect(explicit).not.toBe(internal);
    expect(handedOff).not.toBe(internal);
    expect(handedOffRepeat).toBe(handedOff);
  });

  test("parent-only requests with parsed parent identity remain unnamed", async () => {
    seed([{ uid: "swe-2-high" }]);
    const parent = crypto.randomUUID();
    const headers = new Headers({ "x-codex-parent-thread-id": parent });
    await run("swe-2-high", {}, {}, undefined, headers, { _clientThreadId: parent });
    await run("swe-2-high", {}, {}, undefined, headers, { _clientThreadId: parent });
    expect(new Set(sentTrajectories()).size).toBe(2);
  });

  test("direct parsed client identity is retained when no parent header is present", async () => {
    seed([{ uid: "swe-2-high" }]);
    const direct = crypto.randomUUID();
    await run("swe-2-high", {}, {}, undefined, new Headers(), { _clientThreadId: direct });
    await run("swe-2-high", {}, {}, undefined, new Headers(), { _clientThreadId: direct });
    expect(sentTrajectories()[1]).toBe(sentTrajectories()[0]);
  });

  test("resolved credential and tenant host separate adapter trajectories", async () => {
    const name = crypto.randomUUID();
    seed([{ uid: "swe-2-high" }]);
    await run("swe-2-high", {}, {}, undefined, conversation(name));
    await run("swe-2-high", { apiKey: "other-" + apiKey }, {}, undefined, conversation(name));
    const tenant = "https://server.eu.windsurf.com";
    // The deprecated slot owns this key; resolved tenant must outrank configured US host.
    await saveCredential("devin-cli", { access: apiKey, refresh: apiKey, expires: Number.MAX_SAFE_INTEGER, source: "local-cli", apiBaseUrl: tenant });
    setCachedCatalogForTests(parseCatalogBuffer(encodeMessage(1, Buffer.concat([encodeString(1, "swe-2-high"), encodeString(22, "swe-2-high")])), apiKey, tenant));
    await run("swe-2-high", {}, {}, undefined, conversation(name));
    await run("swe-2-high", { baseUrl: tenant }, {}, undefined, conversation(name));
    const [us, credential, eu, euRepeat] = sentTrajectories();
    expect(new Set([us, credential, eu]).size).toBe(3);
    expect(euRepeat).toBe(eu);
    expect(urls.filter(url => url.endsWith("/GetChatMessage")).slice(-2)).toEqual([
      `${tenant}/exa.api_server_pb.ApiServerService/GetChatMessage`,
      `${tenant}/exa.api_server_pb.ApiServerService/GetChatMessage`,
    ]);
  });

  test("cancellation after claiming releases the retained trajectory", async () => {
    seed([{ uid: "swe-2-high" }]);
    const name = crypto.randomUUID();
    const controller = new AbortController();
    const recorded = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await recorded(input, init);
      if (String(input).endsWith("/GetChatMessage")) controller.abort();
      return response;
    }) as typeof fetch;
    try {
      const events = await run("swe-2-high", {}, {}, controller.signal, conversation(name));
      expect(events.find(event => event.type === "error")).toMatchObject({ status: 499 });
    } finally { globalThis.fetch = recorded; }
    const events = await run("swe-2-high", {}, {}, undefined, conversation(name));
    expect(events.at(-1)?.type).toBe("done");
    expect(sentTrajectories()[1]).toBe(sentTrajectories()[0]);
  });

  test("a thrown send-budget refusal releases the retained trajectory", async () => {
    seed([{ uid: "swe-2-high" }]);
    const headers = conversation(crypto.randomUUID());
    await run("swe-2-high", {}, {}, undefined, headers);
    const sendBudget = createRequestExecutionBudget({ maxTotalModelSends: 0, baseSendAllowance: 0, finalRecoveryAllowance: 0, maxAlternateTargetSends: 0, maxTargetTransitions: 0 }, "devin-trajectory-fixture");
    await expect(run("swe-2-high", {}, {}, undefined, headers, {}, { sendBudget })).rejects.toThrow();
    expect(requests).toHaveLength(1);
    await run("swe-2-high", {}, {}, undefined, headers);
    expect(sentTrajectories()[1]).toBe(sentTrajectories()[0]);
  });

  test("an already cancelled turn never fetches metadata or sends inference", async () => {
    const controller = new AbortController();
    controller.abort();
    const events = await run("swe-2-high", {}, {}, controller.signal);
    expect(events).toContainEqual({ type: "error", message: "client closed request", status: 499, retryable: false });
    expect(urls).toHaveLength(0);
  });

  function sentCascades(): string[] {
    return requests.map(request => (fields(request).get(16)!.value as Buffer).toString("utf8"));
  }

  function sentToolNames(request: Buffer): string[] {
    return [...iterFields(request)]
      .filter(field => field.num === 10)
      .map(field => ([...iterFields(field.value as Buffer)].find(sf => sf.num === 1)!.value as Buffer).toString("utf8"));
  }

  test("honors tool_choice none, allowed_tools, and named tool selection on the wire", async () => {
    seed([{ uid: "swe-2-high", window: 262_000 }]);
    const tools = [
      { name: "alpha", description: "Alpha tool", parameters: { type: "object", properties: {} } },
      { name: "beta", description: "Beta tool", parameters: { type: "object", properties: {} } },
      { name: "gamma", description: "Gamma tool", parameters: { type: "object", properties: {} } },
    ];
    const adapter = createDevinAdapter({ adapter: "devin", apiKey, baseUrl: host });
    const runChoice = async (toolChoice: OcxParsedRequest["options"]["toolChoice"]) => {
      const events: AdapterEvent[] = [];
      await adapter.runTurn!({
        modelId: "swe-2-high",
        stream: true,
        context: { messages: [{ role: "user", content: "pick tool", timestamp: 1 }], tools },
        options: { maxOutputTokens: 64, toolChoice },
      }, { headers: new Headers(), translatorBudget: createTranslatorBudget(), abortSignal: AbortSignal.timeout(3_000) },
      event => { events.push(event); });
      expect(events.at(-1)?.type).toBe("done");
    };

    await runChoice("none");
    await runChoice({ mode: "required", allowedTools: ["alpha", "gamma"] });
    await runChoice({ name: "beta" });

    expect(sentToolNames(requests[0]!)).toEqual([]);
    expect(sentToolNames(requests[1]!)).toEqual(["alpha", "gamma"]);
    expect(sentToolNames(requests[2]!)).toEqual(["beta"]);
    const systemForAllowed = (fields(requests[1]!).get(2)!.value as Buffer).toString("utf8");
    const systemForNamed = (fields(requests[2]!).get(2)!.value as Buffer).toString("utf8");
    expect(systemForAllowed).toContain("Tool choice is required");
    expect(systemForNamed).toContain("beta");
  });

  test("never collides on a shared default cascadeId across separate sessions or principals", async () => {
    seed([{ uid: "swe-2-high", window: 262_000 }]);
    const adapter = createDevinAdapter({ adapter: "devin", apiKey, baseUrl: host });
    const sendTurn = async (opts: {
      messages: OcxParsedRequest["context"]["messages"];
      headers?: Headers;
      principal?: string;
      scope?: OcxParsedRequest["_reasoningReplayScope"];
    }) => {
      const events: AdapterEvent[] = [];
      await adapter.runTurn!({
        modelId: "swe-2-high",
        stream: true,
        context: { messages: opts.messages },
        options: { maxOutputTokens: 64 },
        ...(opts.principal ? { _admissionPrincipalId: opts.principal } : {}),
        ...(opts.scope ? { _reasoningReplayScope: opts.scope } : {}),
      }, { headers: opts.headers ?? new Headers(), translatorBudget: createTranslatorBudget(), abortSignal: AbortSignal.timeout(3_000) },
      event => { events.push(event); });
      expect(events.at(-1)?.type).toBe("done");
    };

    await sendTurn({ messages: [{ role: "user", content: "session alpha", timestamp: 1 }], headers: new Headers({ "x-session-affinity": "aff-a" }), principal: "principal-a" });
    await sendTurn({ messages: [{ role: "user", content: "session beta", timestamp: 1 }], headers: new Headers({ "x-session-affinity": "aff-b" }), principal: "principal-a" });
    await sendTurn({ messages: [{ role: "user", content: "hello principal", timestamp: 1 }], principal: "principal-a" });
    await sendTurn({
      messages: [
        { role: "user", content: "hello principal", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 },
        { role: "user", content: "follow up", timestamp: 3 },
      ],
      principal: "principal-a",
    });
    await sendTurn({ messages: [{ role: "user", content: "hello principal", timestamp: 1 }], principal: "principal-b" });
    await sendTurn({ messages: [{ role: "user", content: "anonymous 1", timestamp: 1 }], headers: conversation("anon-shared"), scope: { clientThreadId: "" } });
    await sendTurn({ messages: [{ role: "user", content: "anonymous 2", timestamp: 1 }], headers: conversation("anon-shared"), scope: { clientThreadId: "" } });
    for (const principal of ["principal-a", "principal-b"]) {
      await sendTurn({ messages: [{ role: "user", content: "shared", timestamp: 1 }], headers: conversation("one-name"), principal });
    }
    const acpSignal = new AbortController().signal;
    for (const key of ["http-owner-a", "http-owner-a", "http-owner-b"]) {
      const events: AdapterEvent[] = [];
      await adapter.runTurn!({
        modelId: "swe-2-high", stream: true, options: { maxOutputTokens: 64 },
        _acpResumeOwner: { key, signal: acpSignal },
        context: { messages: [{ role: "user", content: "keyless http", timestamp: 1 }] },
      }, { headers: new Headers(), translatorBudget: createTranslatorBudget(), abortSignal: AbortSignal.timeout(3_000) },
      event => { events.push(event); });
      expect(events.at(-1)?.type).toBe("done");
    }

    const [affA, affB, pA1, pA2, pB, anon1, anon2, namedA, namedB, acpA1, acpA2, acpB] = sentCascades();
    const [tAffA, tAffB, tPA1, tPA2, tPB] = sentTrajectories();

    expect(affA).not.toBe(affB);
    expect(pA2).toBe(pA1);
    expect(tPA2).toBe(tPA1);
    expect(pB).not.toBe(pA1);
    expect(tPB).not.toBe(tPA1);
    expect(anon1).not.toBe(anon2);
    expect(acpA2).toBe(acpA1);
    expect(acpB).not.toBe(acpA1);
    expect(new Set([affA, affB, pA1, pB, anon1, anon2, namedA, namedB, acpA1, acpB]).size).toBe(10);
    expect(tAffA).not.toBe(tAffB);
  });
});
