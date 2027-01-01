import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { decodeResponseSpill, encodeResponseSpill } from "../../src/responses/state/spill-codec";
import { residentEntryBytes } from "../../src/responses/state/metrics";
import { resetHardenedStateForTests, setAsyncIcaclsRunnerForTests, setPlatformForTests } from "../../src/lib/windows-secret-acl";
import { resetWindowsPrincipalForTests, setAsyncWindowsPrincipalRunnerForTests,
  setWindowsPrincipalRunnerForTests } from "../../src/lib/windows-user-principal";
import { prospectiveResponseSpillBytes, readResponseSpill, responseSpillDirectory,
  setResponseSpillPayloadCapForTests, setSpillIoForTest, writeResponseSpillDurably,
  writeResponseSpillDurablyAsync } from "../../src/responses/spill-store";
import { clearResponseStateForTests, clearResponseStateMemoryForTests, expandPreviousResponseInput,
  flushResponseState, rememberResponseState, setResponseStateByteCapForTests } from "../../src/responses/state";
import { createPassthroughToolInspection } from "../../src/server/responses/passthrough-tool-inspection";
import * as passthroughCompletion from "../../src/server/responses/passthrough-completion";
import { bindUpstreamRequestCompressionConfig, compressUpstreamRequestBody, prepareUpstreamRequestBody,
  setUpstreamRequestCompressionForTests } from "../../src/server/responses/request-compression";
import type { AdapterRequest } from "../../src/adapters/base";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let previousHome: string | undefined;
beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-spill-codec-"));
  process.env.OPENCODEX_HOME = home;
  setPlatformForTests("linux");
  clearResponseStateMemoryForTests();
});
afterEach(() => {
  setResponseStateByteCapForTests(null);
  setResponseSpillPayloadCapForTests(null);
  setSpillIoForTest(null);
  setAsyncIcaclsRunnerForTests(null);
  setWindowsPrincipalRunnerForTests(null);
  setAsyncWindowsPrincipalRunnerForTests(null);
  resetWindowsPrincipalForTests();
  resetHardenedStateForTests();
  clearResponseStateForTests();
  setPlatformForTests(null);
  bindUpstreamRequestCompressionConfig(null);
  setUpstreamRequestCompressionForTests({ maxBodyBytes: null, maxBackgroundBodyBytes: null, backgroundZstd: null });
  removeTreeWithRetry(home);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
});

test("large repeated histories use fewer disk bytes and restore every item", () => {
  const text = "retained tool output 中文 \n".repeat(16_384);
  const state = { createdAt: 123, clientThreadId: "fixture-thread", items: [
    { type: "function_call_output", call_id: "call-preserved", output: text },
    { type: "reasoning", encrypted_content: "opaque-ciphertext", summary: [] },
  ], providerOutputStart: 1 };
  const ref = writeResponseSpillDurably("resp-compressed", state);
  expect(ref.payloadBytes).toBeLessThan(Buffer.byteLength(text) / 2);
  expect(prospectiveResponseSpillBytes("resp-compressed", state)).toBe(ref.payloadBytes);
  expect(statSync(join(responseSpillDirectory(), ref.fileName)).size).toBe(ref.payloadBytes);
  const result = readResponseSpill("resp-compressed", ref);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("compressed spill did not decode");
  expect(JSON.stringify(result.payload.items) === JSON.stringify(state.items)).toBe(true);
  expect(result.payload.clientThreadId).toBe("fixture-thread");
  expect(result.payload.providerOutputStart).toBe(1);
});

test("small legacy JSON remains readable", () => {
  const ref = writeResponseSpillDurably("resp-legacy", { createdAt: 123, items: ["unchanged"] });
  const disk = JSON.parse(readFileSync(join(responseSpillDirectory(), ref.fileName), "utf8"));
  expect(disk.version).toBe(1);
  const result = readResponseSpill("resp-legacy", ref);
  expect(result.ok && result.payload.items[0]).toBe("unchanged");
});

test("unprofitable and oversized encodings retain the original format", () => {
  const entropy = Buffer.from(JSON.stringify({ value: randomBytes(128 * 1024).toString("base64") }));
  expect(encodeResponseSpill(entropy, 256 * 1024 * 1024)).toBe(entropy);
  const oversized = Buffer.from(JSON.stringify({ value: "x".repeat(16 * 1024 * 1024) }));
  expect(encodeResponseSpill(oversized, 256 * 1024 * 1024)).toBe(oversized);
  const overLimit = Buffer.from(JSON.stringify({ value: "x".repeat(256 * 1024) }));
  expect(encodeResponseSpill(overLimit, 128 * 1024)).toBe(overLimit);
});

test("compressed reads enforce decoded bounds and reject malformed envelopes", () => {
  const raw = Buffer.from(JSON.stringify({ version: 1, value: "x".repeat(256 * 1024) }));
  const encoded = encodeResponseSpill(raw, 1024 * 1024);
  expect(decodeResponseSpill(encoded, 128 * 1024)).toEqual({ ok: false, reason: "too_large" });
  const envelope = JSON.parse(encoded.toString("utf8"));
  for (const change of [{ data: "not/base64!" }, { data: "AAAA" }, { decodedBytes: 42 },
    { decodedBytes: raw.byteLength + 1 }, { ocxSpillCodec: "zstd/2" }, { ocxSpillCodec: 1 }, { version: 2 }, { extra: true }]) {
    expect(decodeResponseSpill(Buffer.from(JSON.stringify({ ...envelope, ...change })), 1024 * 1024))
      .toEqual({ ok: false, reason: "corrupt" });
  }
});

test("a payload's own version key never reads as the codec marker", () => {
  // A future RESPONSE_SPILL_VERSION = 2 plain record must stay a plain record.
  for (const size of [16, 256 * 1024]) {
    const plain = Buffer.from(JSON.stringify({ version: 2, encoding: "zstd", decodedBytes: 1, data: "x".repeat(size) }));
    expect(decodeResponseSpill(plain, 1024 * 1024)).toEqual({ ok: true, payload: JSON.parse(plain.toString("utf8")) });
  }
  // And a compressed record round-trips the payload's own version untouched.
  const raw = Buffer.from(JSON.stringify({ version: 2, value: "y".repeat(256 * 1024) }));
  const encoded = encodeResponseSpill(raw, 1024 * 1024);
  expect(encoded).not.toBe(raw);
  const envelope = JSON.parse(encoded.toString("utf8"));
  expect(Object.keys(envelope).sort()).toEqual(["data", "decodedBytes", "ocxSpillCodec"]);
  expect(envelope.ocxSpillCodec).toBe("zstd/1");
  const decoded = decodeResponseSpill(encoded, 1024 * 1024);
  expect(decoded.ok && (decoded.payload as { version: unknown }).version).toBe(2);
  expect(decoded.ok && JSON.stringify(decoded.payload) === raw.toString("utf8")).toBe(true);
});

test("compressed records preserve previous_response_id across a snapshot reload", async () => {
  setResponseStateByteCapForTests(4096);
  const text = "full prefix preserved ".repeat(16_384);
  rememberResponseState({ input: [{ role: "user", content: text }], store: false },
    { id: "resp-restart", status: "completed", output: [{ role: "assistant", content: "done" }] },
    undefined, { force: true, clientThreadId: "fixture-thread" });
  await flushResponseState();
  clearResponseStateMemoryForTests();
  const restored = expandPreviousResponseInput({ previous_response_id: "resp-restart",
    input: [{ role: "user", content: "next" }] }, "fixture-thread") as { input: { content: string }[] };
  expect(restored.input.length).toBe(3);
  expect(restored.input[0]!.content === text).toBe(true);
  const other = expandPreviousResponseInput({ previous_response_id: "resp-restart", input: ["next"] }, "other-thread") as { input: unknown[] };
  expect(other.input.length).toBe(1);
});

function referenceResidentEntryBytes(value: unknown): { sizeBytes: number; serializedBytes: number } | null {
  try {
    let extra = 0;
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "string" && /[^\x00-\xff]/.test(item)) {
        extra += Math.max(0, item.length * 2 - Buffer.byteLength(item, "utf8"));
      }
      return item;
    });
    if (json === undefined) return null;
    const serializedBytes = Buffer.byteLength(json, "utf8");
    return { sizeBytes: serializedBytes + extra, serializedBytes };
  } catch {
    return null;
  }
}

test("residentEntryBytes matches JSON.stringify replacer across edge cases without calling JSON.stringify", () => {
  const shared = { tag: "a".repeat(32) + "한", nums: [0, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY] };
  const circular: Record<string, unknown> = { ok: 1 };
  circular.self = circular;
  const sparse = new Array<number>(3);
  sparse[0] = 1;
  sparse[2] = 3;
  let deep: Record<string, unknown> = { leaf: "ok" };
  for (let i = 0; i < 1200; i++) deep = { next: deep };
  const cases: unknown[] = [
    null, true, false, 0, -0, 42, -3.14159, 1e25, Number.NaN, Number.POSITIVE_INFINITY,
    "", "ascii", "quote\"slash\\\b\t\n\f\r\x00\x07\x1f", "latin1-éÿ", "bmp-Ā", "cjk-한글",
    `${"a".repeat(200)}한`, "😀🎉", `${"a".repeat(50)}😀`, "\ud800", "\udc00", "\udc00\ud800", "a\ud800b",
    { "한글키": "ascii", omitUndef: undefined, omitFn: () => 1, omitSym: Symbol("x"), [Symbol("k")]: "v", keep: "v" },
    [undefined, () => 1, Symbol("s"), null, "x", shared, shared],
    sparse,
    new Date("2026-01-02T03:04:05.678Z"),
    new Date(Number.NaN),
    { toJSON: () => `${"b".repeat(40)}한` },
    { a: { toJSON: () => undefined }, b: [{ toJSON: () => undefined }] },
    { boxedStr: new String(`${"c".repeat(40)}한`), boxedNum: new Number(7), boxedBool: new Boolean(false) },
    undefined, () => 1, Symbol("root"), 1n, circular, deep,
  ];
  const expected = cases.map(referenceResidentEntryBytes);
  const stringifySpy = spyOn(JSON, "stringify");
  try {
    const actual = cases.map(residentEntryBytes);
    expect(actual).toEqual(expected);
    expect(stringifySpy).toHaveBeenCalledTimes(0);
  } finally {
    stringifySpy.mockRestore();
  }
});

test("prospectiveResponseSpillBytes avoids JSON.stringify above 16 MiB and matches exact on-disk size", () => {
  const payloadText = "x".repeat(16 * 1024 * 1024 + 64);
  const state = { createdAt: 456, items: [{ type: "message", content: payloadText }] };
  const exactExpected = Buffer.byteLength(JSON.stringify({ version: 1, responseId: "resp-over-16m", ...state }), "utf8");
  const stringifySpy = spyOn(JSON, "stringify");
  try {
    expect(prospectiveResponseSpillBytes("resp-over-16m", state)).toBe(exactExpected);
    expect(stringifySpy).toHaveBeenCalledTimes(0);
  } finally {
    stringifySpy.mockRestore();
  }
});

test("writeResponseSpillDurablyAsync releases its serialized buffer before awaiting temp ACL hardening", async () => {
  setPlatformForTests("win32");
  const icaclsOk = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  const sidOk = { success: true, exitCode: 0, timedOut: false, stdout: "S-1-5-21-1-2-3-1001\nocx-test\n" };
  setWindowsPrincipalRunnerForTests(() => sidOk);
  setAsyncWindowsPrincipalRunnerForTests(async () => sidOk);
  let weakBuffer: WeakRef<Uint8Array> | undefined;
  let paused = false;
  const tempHardenEntered = Promise.withResolvers<void>();
  const releaseTempHarden = Promise.withResolvers<void>();
  setAsyncIcaclsRunnerForTests(async args => {
    if (!paused && args.some(arg => arg.includes(".response-spill."))) {
      paused = true;
      tempHardenEntered.resolve();
      await releaseTempHarden.promise;
    }
    return icaclsOk;
  });
  setSpillIoForTest({
    write(fd, bytes) {
      weakBuffer = new WeakRef(bytes);
      let offset = 0;
      while (offset < bytes.byteLength) offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
    },
  });
  const state = { createdAt: 789, items: [{ type: "message", content: "z".repeat(64 * 1024) }] };
  const pending = writeResponseSpillDurablyAsync("resp-async-release", state, { aclBudgetMs: 10_000 });
  await tempHardenEntered.promise;
  expect(weakBuffer).toBeDefined();
  let collectedDuringAwait = false;
  for (let i = 0; i < 8; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    Bun.gc(true);
    if (weakBuffer!.deref() === undefined) { collectedDuringAwait = true; break; }
  }
  releaseTempHarden.resolve();
  const ref = await pending;
  expect(collectedDuringAwait).toBe(true);
  const read = readResponseSpill("resp-async-release", ref);
  expect(read.ok).toBe(true);
});

test("refreshToolGuardState skips outbound JSON.parse on canonical forward routes and still parses when needed", () => {
  const makeTools = (provider: OcxProviderConfig, surface?: string) => {
    const rawBody = {
      model: "gpt-5.4",
      tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }],
      input: [{ role: "user", content: "hi" }],
    };
    return createPassthroughToolInspection({
      requestContext: {
        config: { providers: {} } as unknown as OcxConfig,
        logCtx: { model: "gpt-5.4", provider: "p", ...(surface ? { surface } : {}) } as never,
        options: {},
        req: new Request("http://127.0.0.1/v1/responses", { method: "POST" }),
      },
      requestState: {
        route: { provider, providerName: "p", modelId: "gpt-5.4" } as never,
        toolBridgeMaps: {
          toolNsMap: new Map(), freeformToolNames: new Set(), bareCustomToolNames: new Set(),
          bareFunctionToolNames: new Set(), declaredToolNames: new Set(["lookup"]),
        } as never,
        parsed: { _rawBody: rawBody, modelId: "gpt-5.4" } as unknown as OcxParsedRequest,
        translatorBudget: undefined,
        responseStateOptions: () => ({}),
        clientRequestedStream: true,
        inboundWire: "responses",
        clientDeclaredEmptyToolCatalog: false,
      },
      transportState: { genericFailoverAccountId: undefined, passiveQuotaWriterGeneration: 0 } as never,
      responseEffects: {
        routedMuseToolNameAliases: new Map(), plaintextV2AgentMessageToolNames: new Set(),
        routedNamespaceToolAliases: new Map(), plaintextV2AgentMessageAliasedToolNames: new Set(),
        notifyResponseComplete() {},
      },
    });
  };
  const built = {
    url: "https://chatgpt.com/backend-api/codex/responses",
    method: "POST",
    headers: {},
    body: JSON.stringify({
      model: "gpt-5.4",
      tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }, { type: "x_search" }],
      tool_choice: "auto",
      input: [],
    }),
  } as unknown as AdapterRequest;
  const parseSpy = spyOn(passthroughCompletion, "parseOutboundRequestBody");
  try {
    const forwardTools = makeTools({ adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" } as OcxProviderConfig);
    forwardTools.bindInitialBuiltRequest(built);
    expect(parseSpy).toHaveBeenCalledTimes(0);
    expect(forwardTools.getUndeclaredToolGuardActive()).toBe(false);
    expect(forwardTools.declaredWireToolNames.has("lookup")).toBe(true);

    const apiKeyTools = makeTools({ adapter: "openai-responses", authMode: "api-key", baseUrl: "https://api.openai.com/v1" } as OcxProviderConfig);
    apiKeyTools.bindInitialBuiltRequest(built);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(apiKeyTools.getUndeclaredToolGuardActive()).toBe(true);

    const repairTools = makeTools({
      adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex",
      responsesSnapshotRepair: true,
    } as OcxProviderConfig);
    repairTools.bindInitialBuiltRequest(built);
    expect(parseSpy).toHaveBeenCalledTimes(2);
    expect(repairTools.getOutboundRequestScope()?.tool_choice).toBe("auto");

    const xaiTools = makeTools({ adapter: "openai-responses", authMode: "forward", baseUrl: "https://api.x.ai/v1" } as OcxProviderConfig);
    xaiTools.bindInitialBuiltRequest(built);
    expect(parseSpy).toHaveBeenCalledTimes(3);
    expect(xaiTools.providerExecutedCallTypes.size).toBeGreaterThan(0);
  } finally {
    parseSpy.mockRestore();
  }
});

test("PreparedUpstreamBody releases canonical >16 MiB source and coded buffers on mismatch", async () => {
  bindUpstreamRequestCompressionConfig({});
  setUpstreamRequestCompressionForTests({ maxBodyBytes: 1024, maxBackgroundBodyBytes: 64 * 1024 });
  const endpoint = "https://chatgpt.com/backend-api/codex/responses";
  const body = JSON.stringify({ input: "m".repeat(4096) });
  const prepared = (await prepareUpstreamRequestBody(endpoint, body, new Headers()))!;
  expect(prepared).toBeDefined();
  const replaced = JSON.stringify({ input: "r".repeat(4096) });
  expect(compressUpstreamRequestBody(endpoint, replaced, new Headers(), undefined, prepared)).toBeNull();
  expect(prepared.take(body)).toBeUndefined();
});
