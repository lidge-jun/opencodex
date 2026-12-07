import http2 from "node:http2";
import { EventEmitter } from "node:events";
import zlib from "node:zlib";
import { describe, expect, spyOn, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  AgentServerMessageSchema,
  InteractionUpdateSchema,
  TextDeltaUpdateSchema,
  TokenDeltaUpdateSchema,
  TurnEndedUpdateSchema,
} from "../../../src/adapters/cursor/gen/agent_pb";
import { encodeConnectFrame } from "../../../src/adapters/cursor/framing";
import { decompressConnectFramePayload } from "../../../src/adapters/cursor/connect-decompress";
import * as compression from "../../../src/adapters/cursor/connect-decompress";
import { CursorH2SessionPool } from "../../../src/adapters/cursor/h2-pool";
import { createLiveCursorTransport } from "../../../src/adapters/cursor/live-transport";
import type { CursorServerMessage } from "../../../src/adapters/cursor/types";
import type { OcxProviderConfig } from "../../../src/types";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";

function scriptedHttp1Fetch(
  frames: Uint8Array[],
  headers: Record<string, string> = { "content-type": "application/connect+proto" },
): typeof fetch {
  let runController!: ReadableStreamDefaultController<Uint8Array>;
  let delivered = false;
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    if (url.pathname === "/agent.v1.AgentService/RunSSE") {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { runController = controller; },
      }), { status: 200, headers });
    }
    if (url.pathname === "/aiserver.v1.BidiService/BidiAppend") {
      if (!delivered) {
        delivered = true;
        queueMicrotask(() => {
          for (const frame of frames) runController.enqueue(frame);
          runController.close();
        });
      }
      return new Response(new Uint8Array(), { status: 200 });
    }
    throw new Error(`unexpected path ${url.pathname}`);
  }) as typeof fetch;
}

describe("Cursor transport hardening (compression, abort cleanup, H2 pool GOAWAY)", () => {
  for (const terminal of ["remote trailer", "user abort", "connection error"] as const) {
    test(`ordered HTTP/2 trailer with pending compressed DATA: ${terminal}`, async () => {
      const opened = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const stream = Object.assign(new EventEmitter(), {
        write: () => { opened.resolve(); return true; }, resume() {}, pause() {}, close() {},
      });
      const session = Object.assign(new EventEmitter(), { request: () => stream, close() {} });
      const connect = spyOn(http2, "connect").mockReturnValue(session as unknown as http2.ClientHttp2Session);
      const original = compression.decompressConnectFramePayload;
      const decode = spyOn(compression, "decompressConnectFramePayload").mockImplementation(async (...args) => {
        entered.resolve();
        await resume.promise;
        return original(...args);
      });
      const transport = createLiveCursorTransport({
        provider: { adapter: "cursor", baseUrl: "https://cursor.example", apiKey: "test-token" },
        translatorBudget: createTestTranslatorBudget(), firstFrameTimeoutMs: 2_000,
      });
      const controller = new AbortController();
      const events: CursorServerMessage[] = [];
      const run = (async () => {
        try {
          for await (const event of transport.run({ modelId: "claude-opus-5", conversationId: "cursor_trailers",
            system: [], messages: [{ role: "user", content: "hi" }] }, controller.signal)) events.push(event);
        } catch (error) { return error; }
        throw new Error("expected a terminal error");
      })();
      try {
        await Promise.race([opened.promise, run.then(error => { throw error; })]);
        stream.emit("response", { "connect-content-encoding": "gzip" });
        const updates = [
          create(InteractionUpdateSchema, { message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text: "before trailer" }) } }),
          create(InteractionUpdateSchema, { message: { case: "tokenDelta", value: create(TokenDeltaUpdateSchema, { tokens: 3 }) } }),
        ];
        for (const value of updates) {
          const data = toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, { message: { case: "interactionUpdate", value } }));
          stream.emit("data", encodeConnectFrame(zlib.gzipSync(data), { compressed: true }));
        }
        await entered.promise;
        stream.emit("trailers", { "grpc-status": "13", "grpc-message": "fixture trailer" });
        if (terminal === "remote trailer") {
          stream.emit("end");
          resume.resolve();
          const error = await run;
          expect(String(error)).toContain("fixture trailer");
          expect(error).toMatchObject({ partialUsage: { outputTokens: 3 } });
          expect(events).toContainEqual({ type: "text", text: "before trailer" });
        } else {
          if (terminal === "user abort") controller.abort();
          else session.emit("error", new Error("fixture connection failed"));
          // The decoder is still held. These local/fatal events must settle the run immediately.
          expect(String(await run)).toMatch(terminal === "user abort" ? /abort/i : /fixture connection failed/);
          expect(events).toHaveLength(0);
        }
      } finally {
        resume.resolve();
        controller.abort();
        await transport.close?.();
        await run.catch(() => {});
        decode.mockRestore();
        connect.mockRestore();
      }
    });
  }

  test("decodes gzip-compressed Connect data and END_STREAM frames", async () => {
    const textMsg = (text: string) => toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, {
      message: {
        case: "interactionUpdate",
        value: create(InteractionUpdateSchema, {
          message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) },
        }),
      },
    }));
    const endTurnMsg = toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, {
      message: {
        case: "interactionUpdate",
        value: create(InteractionUpdateSchema, {
          message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
        }),
      },
    }));
    const frames = [
      encodeConnectFrame(zlib.gzipSync(textMsg("first")), { compressed: true }),
      encodeConnectFrame(textMsg("middle")),
      encodeConnectFrame(zlib.gzipSync(textMsg("last")), { compressed: true }),
      encodeConnectFrame(new Uint8Array(zlib.gzipSync(endTurnMsg)), { compressed: true }),
      encodeConnectFrame(new Uint8Array(zlib.gzipSync(new TextEncoder().encode("{}"))), { compressed: true, endStream: true }),
    ];

    const provider: OcxProviderConfig & { fetch: typeof fetch } = {
      adapter: "cursor",
      baseUrl: "https://api2.cursor.sh",
      apiKey: "test-token",
      upstreamHttpVersion: "http1.1",
      fetch: scriptedHttp1Fetch(frames, {
        "content-type": "application/connect+proto",
        "connect-content-encoding": "gzip",
      }),
    };
    const transport = createLiveCursorTransport({
      provider,
      translatorBudget: createTestTranslatorBudget(),
      firstFrameTimeoutMs: 2_000,
    });
    const messages: CursorServerMessage[] = [];
    try {
      for await (const msg of transport.run({
        modelId: "claude-opus-5",
        conversationId: "cursor_gzip_ok",
        system: [],
        messages: [{ role: "user", content: "hi" }],
      })) messages.push(msg);
    } finally {
      await transport.close?.();
    }

    expect(messages.filter(m => m.type === "text").map(m => m.text)).toEqual(["first", "middle", "last"]);
    expect(messages.filter(m => m.type === "done")).toHaveLength(1);
    expect(messages.at(-1)).toMatchObject({ type: "done" });
  });

  test("decodes gzip-compressed Connect END_STREAM error payload instead of losing the error code", async () => {
    const errPayload = new TextEncoder().encode(JSON.stringify({
      error: { code: "resource_exhausted", message: "too many requests" },
    }));
    const frames = [
      encodeConnectFrame(new Uint8Array(zlib.gzipSync(errPayload)), { compressed: true, endStream: true }),
    ];
    const provider: OcxProviderConfig & { fetch: typeof fetch } = {
      adapter: "cursor",
      baseUrl: "https://api2.cursor.sh",
      apiKey: "test-token",
      upstreamHttpVersion: "http1.1",
      fetch: scriptedHttp1Fetch(frames, {
        "content-type": "application/connect+proto",
        "connect-content-encoding": "gzip",
      }),
    };
    const transport = createLiveCursorTransport({
      provider,
      translatorBudget: createTestTranslatorBudget(),
      firstFrameTimeoutMs: 2_000,
    });
    let caught: Error | undefined;
    try {
      for await (const _msg of transport.run({
        modelId: "claude-opus-5",
        conversationId: "cursor_gzip_err",
        system: [],
        messages: [{ role: "user", content: "hi" }],
      })) { /* drain */ }
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    } finally {
      await transport.close?.();
    }

    expect(caught).toBeDefined();
    expect(caught!.message).toContain("resource_exhausted");
    expect(caught!.message).toContain("too many requests");
  });

  test("removes AbortSignal listener on normal turn completion (no closure leak)", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    let added = 0;
    let removed = 0;
    const origAdd = signal.addEventListener.bind(signal);
    const origRemove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (type === "abort") added += 1;
      return origAdd(type, listener, opts);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
      if (type === "abort") removed += 1;
      return origRemove(type, listener, opts);
    }) as typeof signal.removeEventListener;

    const frames = [
      encodeConnectFrame(new TextEncoder().encode("{}"), { endStream: true }),
    ];
    const provider: OcxProviderConfig & { fetch: typeof fetch } = {
      adapter: "cursor",
      baseUrl: "https://api2.cursor.sh",
      apiKey: "test-token",
      upstreamHttpVersion: "http1.1",
      fetch: scriptedHttp1Fetch(frames),
    };
    const transport = createLiveCursorTransport({
      provider,
      translatorBudget: createTestTranslatorBudget(),
      firstFrameTimeoutMs: 2_000,
    });
    try {
      for await (const _msg of transport.run({
        modelId: "claude-opus-5",
        conversationId: "cursor_abort_cleanup",
        system: [],
        messages: [{ role: "user", content: "hi" }],
      }, signal)) { /* drain */ }
    } finally {
      await transport.close?.();
    }

    expect(added).toBeGreaterThan(0);
    expect(removed).toBe(added);
  });

  test("CursorH2SessionPool evicts session on graceful GOAWAY without destroying accepted in-flight streams", async () => {
    const server = http2.createServer();
    server.on("stream", (stream) => {
      stream.on("error", () => {});
      // Send a graceful GOAWAY (NO_ERROR = 0, lastStreamID = this stream's id), then complete this stream.
      stream.session.goaway(http2.constants.NGHTTP2_NO_ERROR, stream.id ?? 1);
      setTimeout(() => {
        if (!stream.closed && !stream.destroyed) {
          stream.respond({ ":status": 200 });
          stream.end("accepted-ok");
        }
      }, 30);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const pool = new CursorH2SessionPool();
    try {
      const req = pool.request(baseUrl, { ":method": "POST", ":path": "/ok" });
      req.end();
      const body = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("error", reject);
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      expect(body).toBe("accepted-ok");
      expect(pool.size).toBe(0);
    } finally {
      await pool.shutdown();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("decompressConnectFramePayload bounds ordinary output and preserves encoding errors", async () => {
    const small = zlib.gzipSync(Buffer.from("hello"));
    await expect(decompressConnectFramePayload(small, "gzip", 4)).rejects.toMatchObject({ code: "payload_too_large" });
    await expect(decompressConnectFramePayload(small, "unknown", 8)).rejects.toThrow(/Unsupported Connect frame/);
  });

  test("each completed compressed frame releases its allowance for the next frame", async () => {
    const plain = Buffer.from("hello");
    const packed = zlib.gzipSync(plain);
    const signal = new AbortController().signal;
    for (let i = 0; i < 6; i++) {
      expect(Buffer.from(await decompressConnectFramePayload(packed, "gzip", plain.length, signal))).toEqual(plain);
    }
  });

  test("cancelling queued compressed work prevents delivery from every codec", async () => {
    const plain = Buffer.from("ok");
    const fixtures = [
      ["gzip", zlib.gzipSync(plain)], ["deflate", zlib.deflateSync(plain)],
      ["br", zlib.brotliCompressSync(plain)], ["zstd", zlib.zstdCompressSync(plain)], ["identity", plain],
    ] as const;
    for (const [encoding, packed] of fixtures) {
      expect(Buffer.from(await decompressConnectFramePayload(packed, encoding, 8, new AbortController().signal))).toEqual(plain);
      const controller = new AbortController();
      const pending = decompressConnectFramePayload(packed, encoding, 8, controller.signal);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    }
  });

  test("aborting a run after a compressed frame drops queued work and releases transport accounting", async () => {
    const makeTextFrame = (text: string) => encodeConnectFrame(zlib.gzipSync(toBinary(
      AgentServerMessageSchema, create(AgentServerMessageSchema, { message: {
        case: "interactionUpdate", value: create(InteractionUpdateSchema, { message: {
          case: "textDelta", value: create(TextDeltaUpdateSchema, { text }),
        } }),
      } }),
    )), { compressed: true });
    const frames = [makeTextFrame("first"), makeTextFrame("next"), makeTextFrame("last")];
    const budget = createTestTranslatorBudget();
    const provider = { adapter: "cursor", baseUrl: "https://cursor.example", apiKey: "test-token",
      upstreamHttpVersion: "http1.1", fetch: scriptedHttp1Fetch(frames, {
        "content-type": "application/connect+proto", "connect-content-encoding": "gzip",
      }) } satisfies OcxProviderConfig & { fetch: typeof fetch };
    const transport = createLiveCursorTransport({ provider, translatorBudget: budget, firstFrameTimeoutMs: 2_000 });
    const signal = new AbortController();
    const text: string[] = [];
    let failure: unknown;
    try {
      for await (const msg of transport.run({ modelId: "claude-opus-5", conversationId: "cursor_abort_frames",
        system: [], messages: [{ role: "user", content: "hi" }] }, signal.signal)) {
        if (msg.type === "text") {
          text.push(msg.text);
          signal.abort();
        }
      }
    } catch (error) {
      failure = error;
    } finally {
      await transport.close?.();
    }
    expect(String(failure)).toMatch(/abort/i);
    expect(text).toEqual(["first"]);
    // close() returns without waiting for a submitted native callback. Its frame lease
    // must be retired when that callback and the existing serialized work chain settle.
    const deadline = performance.now() + 2_000;
    while (budget.snapshot().currentBytes > 0 && performance.now() < deadline) await Bun.sleep(1);
    expect(budget.snapshot().currentBytes).toBe(0);
  });
});
