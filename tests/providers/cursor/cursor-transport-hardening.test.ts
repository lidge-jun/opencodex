import http2 from "node:http2";
import { createHash } from "node:crypto";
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
import { ConnectFrameError, encodeConnectFrame } from "../../../src/adapters/cursor/framing";
import {
  CURSOR_CONNECT_COMPRESSION_RATIO_FLOOR_BYTES,
  CURSOR_CONNECT_COMPRESSION_RATIO_LIMIT,
  CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES,
  connectFrameDecompressionLimit,
  decompressConnectFramePayload,
} from "../../../src/adapters/cursor/connect-decompress";
import * as compression from "../../../src/adapters/cursor/connect-decompress";
import { CursorH2SessionPool } from "../../../src/adapters/cursor/h2-pool";
import { CursorHttp1BidiConnection } from "../../../src/adapters/cursor/http1-bidi";
import { createLiveCursorTransport } from "../../../src/adapters/cursor/live-transport";
import type { CursorServerMessage } from "../../../src/adapters/cursor/types";
import type { OcxProviderConfig } from "../../../src/types";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";

function scriptedHttp1Fetch(
  frames: Uint8Array[],
  headers: Record<string, string> = { "content-type": "application/connect+proto" },
  paceMs?: number,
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
        if (paceMs === undefined) {
          queueMicrotask(() => {
            for (const frame of frames) runController.enqueue(frame);
            runController.close();
          });
        } else {
          // Deliver one frame at a time so earlier frames, and the opening append, settle first.
          void (async () => {
            try {
              for (const frame of frames) { await Bun.sleep(paceMs); runController.enqueue(frame); }
              runController.close();
            } catch { /* the transport already cancelled the body */ }
          })();
        }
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
      let paused = false;
      const stream = Object.assign(new EventEmitter(), {
        write: () => { opened.resolve(); return true; }, resume() { paused = false; }, pause() { paused = true; }, close() {},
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
        await Promise.race([entered.promise, run.then(error => { throw error; })]);
        expect(paused).toBe(true);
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

  test("reads resume after a compressed decode when a max-size frame tail is still in flight", async () => {
    const textMsg = (text: string) => toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, {
      message: { case: "interactionUpdate", value: create(InteractionUpdateSchema, {
        message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) },
      }) },
    }));
    const endTurnMsg = toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, {
      message: { case: "interactionUpdate", value: create(InteractionUpdateSchema, {
        message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
      }) },
    }));
    // A 16 MiB payload that protobuf accepts and ignores (unknown field 100, length-delimited).
    const raw = Buffer.alloc(16 * 1024 * 1024, 0x41);
    let length = raw.byteLength - 6;
    const header = [0xa2, 0x06];
    while (length >= 0x80) { header.push((length & 0x7f) | 0x80); length >>>= 7; }
    header.push(length);
    expect(header).toHaveLength(6);
    raw.set(header);
    const big = encodeConnectFrame(raw);
    // A small frame decodes under the 8 MiB floor; a large incompressible one gets the 16 MiB
    // ceiling, which the transport clips to the remaining buffer space (exactly 32 MiB in total).
    let seed = 0x2545f491;
    const noisy = Array.from({ length: 160 * 1024 }, () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[seed >>> 26];
    }).join("");
    for (const text of ["first", noisy]) {
      const gzipped = zlib.gzipSync(textMsg(text));
      if (text === noisy) expect(gzipped.byteLength * 200).toBeGreaterThan(16 * 1024 * 1024);
      const compressed = encodeConnectFrame(gzipped, { compressed: true });
      // The first read holds a compressed frame and all but the last byte of the max-size frame,
      // which leaves more than the resume mark buffered when the decode finishes.
      const first = Buffer.concat([compressed, big.subarray(0, big.byteLength - 1)]);
      const second = Buffer.concat([
        big.subarray(big.byteLength - 1),
        encodeConnectFrame(endTurnMsg),
        encodeConnectFrame(new TextEncoder().encode("{}"), { endStream: true }),
      ]);
      const transport = createLiveCursorTransport({
        provider: { adapter: "cursor", baseUrl: "https://cursor.example", apiKey: "fixture", upstreamHttpVersion: "http1.1" },
        fetch: scriptedHttp1Fetch([first, second], {
          "content-type": "application/connect+proto", "connect-content-encoding": "gzip",
        }, 50),
        translatorBudget: createTestTranslatorBudget(), firstFrameTimeoutMs: 2_000, streamSilenceFailMs: 1_000,
      });
      const messages: CursorServerMessage[] = [];
      let failure: unknown;
      try {
        for await (const msg of transport.run({ modelId: "fixture", conversationId: "cursor_resume_after_decode",
          system: [], messages: [{ role: "user", content: "hi" }] })) messages.push(msg);
      } catch (error) { failure = error; }
      finally { await transport.close?.(); }
      expect(failure).toBeUndefined();
      expect(messages.filter(m => m.type === "text").map(m => m.text).join("")).toBe(text);
      expect(messages.at(-1)).toMatchObject({ type: "done" });
    }
  });

  test("reads resume when decoded output fills the buffer and only a frame tail remains", async () => {
    const endTurnMsg = toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, {
      message: { case: "interactionUpdate", value: create(InteractionUpdateSchema, {
        message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
      }) },
    }));
    // A protobuf message protobuf ignores: unknown field 100, length-delimited, 4-byte varint length.
    const unknownField = (size: number, prefix?: Uint8Array) => {
      const raw = Buffer.alloc(size, 0);
      if (prefix) raw.set(prefix, 6);
      let length = size - 6;
      const header = [0xa2, 0x06];
      while (length >= 0x80) { header.push((length & 0x7f) | 0x80); length >>>= 7; }
      header.push(length);
      expect(header).toHaveLength(6);
      raw.set(header);
      return raw;
    };
    const tail = encodeConnectFrame(unknownField(16 * 1024 * 1024, Buffer.alloc(0)));
    let seed = 0x6a09e667;
    const noise = Uint8Array.from({ length: 128 * 1024 }, () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed >>> 24; });
    // Size the decoded output to exactly the space left after the compressed frame payload and the
    // incomplete tail are buffered, so the retained output brings the buffer to 32 MiB.
    let size = 16 * 1024 * 1024 - 256 * 1024;
    let gzipped = zlib.gzipSync(unknownField(size, noise));
    for (let i = 0; i < 20; i++) {
      const next = 32 * 1024 * 1024 - gzipped.byteLength - (tail.byteLength - 1);
      if (next === size) break;
      size = next;
      gzipped = zlib.gzipSync(unknownField(size, noise));
    }
    expect(size + gzipped.byteLength + tail.byteLength - 1).toBe(32 * 1024 * 1024);
    expect(gzipped.byteLength * 200).toBeGreaterThan(size);
    const first = Buffer.concat([encodeConnectFrame(gzipped, { compressed: true }), tail.subarray(0, tail.byteLength - 1)]);
    const second = Buffer.concat([
      tail.subarray(tail.byteLength - 1),
      encodeConnectFrame(endTurnMsg),
      encodeConnectFrame(new TextEncoder().encode("{}"), { endStream: true }),
    ]);
    const transport = createLiveCursorTransport({
      provider: { adapter: "cursor", baseUrl: "https://cursor.example", apiKey: "fixture", upstreamHttpVersion: "http1.1" },
      fetch: scriptedHttp1Fetch([first, second], {
        "content-type": "application/connect+proto", "connect-content-encoding": "gzip",
      }, 50),
      translatorBudget: createTestTranslatorBudget(), firstFrameTimeoutMs: 2_000, streamSilenceFailMs: 1_000,
    });
    const messages: CursorServerMessage[] = [];
    let failure: unknown;
    try {
      for await (const msg of transport.run({ modelId: "fixture", conversationId: "cursor_resume_after_full_output",
        system: [], messages: [{ role: "user", content: "hi" }] })) messages.push(msg);
    } catch (error) { failure = error; }
    finally { await transport.close?.(); }
    expect(failure).toBeUndefined();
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

  for (const terminal of ["clean", "error", "user abort"] as const) test(`accepted compressed END_STREAM precedes a later body-read error: ${terminal}`, async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const original = compression.decompressConnectFramePayload;
    const decode = spyOn(compression, "decompressConnectFramePayload").mockImplementation(async (...args) => {
      entered.resolve();
      await resume.promise;
      return original(...args);
    });
    const text = toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, { message: {
      case: "interactionUpdate", value: create(InteractionUpdateSchema, { message: {
        case: "textDelta", value: create(TextDeltaUpdateSchema, { text: "before terminal" }),
      } }),
    } }));
    const envelope = terminal === "error" ? { error: { code: "resource_exhausted", message: "terminal quota" } } : {};
    const frames = Buffer.concat([
      encodeConnectFrame(text),
      encodeConnectFrame(zlib.gzipSync(Buffer.from(JSON.stringify(envelope))), { compressed: true, endStream: true }),
    ]);
    let body!: ReadableStreamDefaultController<Uint8Array>;
    let delivered = false;
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      if (new URL(String(input)).pathname.endsWith("/RunSSE")) {
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }), {
          headers: { "content-type": "application/connect+proto", "connect-content-encoding": "gzip" },
        });
      }
      if (!delivered) { delivered = true; body.enqueue(frames); }
      return new Response(new Uint8Array());
    }) as typeof fetch;
    const transport = createLiveCursorTransport({
      provider: { adapter: "cursor", baseUrl: "https://cursor.example", apiKey: "fixture", upstreamHttpVersion: "http1.1" },
      fetch: fetchImpl, translatorBudget: createTestTranslatorBudget(), firstFrameTimeoutMs: 2_000,
    });
    const abort = new AbortController();
    const events: CursorServerMessage[] = [];
    let settled = false;
    const run = (async () => {
      try {
        for await (const event of transport.run({ modelId: "fixture", conversationId: "cursor_terminal_order",
          system: [], messages: [{ role: "user", content: "hi" }] }, abort.signal)) events.push(event);
      } catch (error) { return error; }
      finally { settled = true; }
    })();
    try {
      await Promise.race([entered.promise, run.then(error => { throw error ?? new Error("turn ended before terminal decode"); })]);
      body.error(new Error("later body-read failure"));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      if (terminal === "user abort") abort.abort();
      else resume.resolve();
      const error = await run;
      expect(events).toContainEqual({ type: "text", text: "before terminal" });
      if (terminal === "clean") {
        expect(error).toBeUndefined();
        expect(events.filter(event => event.type === "done")).toHaveLength(1);
      } else {
        expect(String(error)).toMatch(terminal === "error" ? /resource_exhausted.*terminal quota/ : /abort/i);
        expect(events.some(event => event.type === "done")).toBe(false);
      }
    } finally {
      resume.resolve(); abort.abort();
      await transport.close?.(); await run;
      decode.mockRestore();
    }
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

  test("RunSSE delivers EOF after its last chunk even when the decoder paused reads", async () => {
    const ended = Promise.withResolvers<void>();
    const events: string[] = [];
    const connection = new CursorHttp1BidiConnection({
      baseUrl: "https://cursor.example", token: "fixture", clientVersion: "test", sessionId: "test",
      requestId: "test", translatorBudget: createTestTranslatorBudget(),
      fetch: (async () => new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(Uint8Array.of(1)); controller.close();
      } }))) as typeof fetch,
      callbacks: { onCommitted() {}, onData() { events.push("data"); connection.pause(); },
        onEnd() { events.push("end"); ended.resolve(); }, onError: ended.reject },
    });
    connection.start();
    try { await ended.promise; expect(events).toEqual(["data", "end"]); } finally { connection.close(); }
  });

  for (const collision of ["none", "decode", "delivery"] as const) test(`live compressed-frame output reservation (collision=${collision})`, async () => {
    const limit = 4096;
    const budget = createTestTranslatorBudget({ maxTurnBytes: limit });
    const releaseObservation = budget.observeExternallyCapped("mcp_payload", 32);
    const sample = Array.from({ length: 24 }, (_, i) => createHash("sha256").update(String(i)).digest("hex").slice(0, 28)).join("");
    const lines = Array.from({ length: 10 }, (_, i) => `${i}: ${sample}`);
    const payloads = lines.map(text => {
      const message = create(AgentServerMessageSchema, { message: { case: "interactionUpdate", value: create(InteractionUpdateSchema, {
        message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text }) },
      }) } });
      return toBinary(AgentServerMessageSchema, message);
    });
    const frames = payloads.map(payload => encodeConnectFrame(zlib.gzipSync(payload), { compressed: true }));
    // Every overlap for the active frame fits. Reading all later chunks before decoding does not.
    expect(frames.reduce((sum, frame) => sum + frame.byteLength, 0) + sample.length).toBeGreaterThan(limit);
    const chunks = collision !== "none" ? [frames[0]!] : [
      frames[0]!.subarray(0, 3),
      Buffer.concat([frames[0]!.subarray(3), frames[1]!, frames[2]!.subarray(0, 3)]),
      frames[2]!.subarray(3), ...frames.slice(3), encodeConnectFrame(Buffer.from("{}"), { endStream: true }),
    ];
    const ready = Promise.withResolvers<void>();
    const feed = Promise.withResolvers<void>();
    let reads = 0;
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      if (new URL(String(input)).pathname.endsWith("/RunSSE")) {
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            await feed.promise;
            if (reads === chunks.length) controller.close();
            else controller.enqueue(chunks[reads++]!);
          },
        }, { highWaterMark: 0 }), { headers: { "content-type": "application/connect+proto", "connect-content-encoding": "gzip" } });
      }
      ready.resolve();
      return new Response(new Uint8Array());
    }) as typeof fetch;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const original = compression.decompressConnectFramePayload;
    const decode = spyOn(compression, "decompressConnectFramePayload").mockImplementation(async (...args) => {
      entered.resolve();
      await resume.promise;
      return original(...args);
    });
    const transport = createLiveCursorTransport({
      provider: { adapter: "cursor", baseUrl: "https://cursor.example", apiKey: "fixture", upstreamHttpVersion: "http1.1" },
      fetch: fetchImpl, translatorBudget: budget, firstFrameTimeoutMs: 2_000,
    });
    const events: CursorServerMessage[] = [];
    const abort = new AbortController();
    const run = (async () => {
      try {
        for await (const event of transport.run({ modelId: "fixture", conversationId: "cursor_budget_fixture",
          system: [], messages: [{ role: "user", content: "hi" }] }, abort.signal)) events.push(event);
      } catch (error) { return error; }
    })();
    let held: ReturnType<typeof budget.reserveTransient> | undefined;
    try {
      await Promise.race([ready.promise, run.then(error => { throw error ?? new Error("turn ended before RunSSE"); })]);
      await new Promise<void>(resolve => setImmediate(resolve)); // the synthetic BidiAppend has settled
      if (collision !== "none") {
        const outputRoom = collision === "decode" ? 8 : payloads[0]!.byteLength + 8;
        held = budget.reserveTransient(budget.availableTurnBytes() - frames[0]!.byteLength - outputRoom, { kind: "retained_collectors" });
      }
      const baseline = budget.availableTurnBytes();
      const baselineOwned = budget.snapshot().currentBytes;
      feed.resolve();
      await Promise.race([entered.promise, run.then(error => { throw error ?? new Error("turn ended before decoding"); })]);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(reads).toBe(collision !== "none" ? 1 : 2);
      expect(budget.availableTurnBytes()).toBe(0); // input and the native output ceiling jointly reserve the test budget
      resume.resolve();
      const error = await run;
      if (collision !== "none") {
        expect(error).toMatchObject({ code: "translation_buffer_limit" });
        expect(events).toHaveLength(0);
      } else {
        expect(error).toBeUndefined();
        expect(events.filter(e => e.type === "text").map(e => e.text)).toEqual(lines);
        expect(events.filter(e => e.type === "done")).toHaveLength(1);
      }
      const deadline = performance.now() + 2000;
      while (budget.availableTurnBytes() !== baseline && performance.now() < deadline) await Bun.sleep(1);
      expect(budget.availableTurnBytes()).toBe(baseline); // prior to close or budget disposal
      expect(budget.snapshot().currentBytes).toBe(baselineOwned);
    } finally {
      feed.resolve(); resume.resolve(); abort.abort();
      await transport.close?.(); await run;
      decode.mockRestore(); held?.release();
      releaseObservation();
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

  test("decompressConnectFramePayload asynchronously preserves supported codecs and rejects ratio bombs", async () => {
    const ordinary = new TextEncoder().encode("ordinary compressed Cursor frame");
    const codecs = [
      { encoding: "gzip", async: "gunzip", sync: "gunzipSync", payload: zlib.gzipSync(ordinary) },
      { encoding: "deflate", async: "inflate", sync: "inflateSync", payload: zlib.deflateSync(ordinary) },
      { encoding: "br", async: "brotliDecompress", sync: "brotliDecompressSync", payload: zlib.brotliCompressSync(ordinary) },
      { encoding: "zstd", async: "zstdDecompress", sync: "zstdDecompressSync", payload: zlib.zstdCompressSync(ordinary) },
    ] as const;
    for (const codec of codecs) {
      const asyncCodec = spyOn(zlib, codec.async);
      const syncCodec = spyOn(zlib, codec.sync);
      try {
        expect(await decompressConnectFramePayload(codec.payload, codec.encoding, CURSOR_CONNECT_COMPRESSION_RATIO_FLOOR_BYTES)).toEqual(ordinary);
        expect(asyncCodec).toHaveBeenCalledTimes(1);
        expect(syncCodec).not.toHaveBeenCalled();
      } finally {
        asyncCodec.mockRestore(); syncCodec.mockRestore();
      }
    }

    const bomb = new Uint8Array(zlib.gzipSync(Buffer.alloc(16 * 1024 * 1024, 0x41)));
    const bombLimit = connectFrameDecompressionLimit(
      bomb.byteLength,
      16 * 1024 * 1024,
      CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES,
    );
    expect(bombLimit).toBe(CURSOR_CONNECT_COMPRESSION_RATIO_FLOOR_BYTES);
    let bombError: unknown;
    try {
      await decompressConnectFramePayload(bomb, "gzip", bombLimit);
    } catch (err) {
      bombError = err;
    }
    expect(bombError).toBeInstanceOf(ConnectFrameError);
    expect((bombError as ConnectFrameError).code).toBe("payload_too_large");
    await expect(decompressConnectFramePayload(Uint8Array.of(1, 2, 3), "lz4-unknown", 4096)).rejects.toThrow(
      /Unsupported Connect frame compression encoding/,
    );
  });

  test("Connect decompression limit applies ratio, frame, and cumulative turn ceilings", () => {
    expect(connectFrameDecompressionLimit(1, 16 * 1024 * 1024, CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES))
      .toBe(CURSOR_CONNECT_COMPRESSION_RATIO_FLOOR_BYTES);
    expect(connectFrameDecompressionLimit(64 * 1024, 16 * 1024 * 1024, CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES))
      .toBe(64 * 1024 * CURSOR_CONNECT_COMPRESSION_RATIO_LIMIT);
    expect(connectFrameDecompressionLimit(64 * 1024, 16 * 1024 * 1024, 4 * 1024 * 1024))
      .toBe(4 * 1024 * 1024);
    // 128 KiB x 200 exceeds the 16 MiB frame cap, which then bounds the decode.
    expect(connectFrameDecompressionLimit(128 * 1024, 16 * 1024 * 1024, CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES))
      .toBe(16 * 1024 * 1024);
    expect(() => connectFrameDecompressionLimit(1, 16 * 1024 * 1024, 0))
      .toThrow(expect.objectContaining({ code: "payload_too_large" }));
  });

  test("a frame that would expand past the 16 MiB frame cap is rejected below the turn allowance", async () => {
    // About 256 KiB of incompressible bytes followed by zeros: 20 MiB decoded, so the ratio allows more than 16 MiB.
    const plain = Buffer.alloc(20 * 1024 * 1024, 0);
    let seed = 0x9e3779b9;
    for (let i = 0; i < 256 * 1024; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; plain[i] = seed >>> 24; }
    const compressed = new Uint8Array(zlib.gzipSync(plain));
    const limit = connectFrameDecompressionLimit(compressed.byteLength, 16 * 1024 * 1024, CURSOR_CONNECT_MAX_DECOMPRESSED_TURN_BYTES);
    expect(compressed.byteLength * CURSOR_CONNECT_COMPRESSION_RATIO_LIMIT).toBeGreaterThan(20 * 1024 * 1024);
    expect(limit).toBe(16 * 1024 * 1024);
    await expect(decompressConnectFramePayload(compressed, "gzip", limit)).rejects.toMatchObject({ code: "payload_too_large" });
  });

  test("compressed-flag identity frames count toward the cumulative turn allowance", async () => {
    // Identity bytes are full size on the wire, so use frames small enough to drain through the read buffer.
    const raw = Buffer.alloc(4 * 1024 * 1024, 0x41);
    // Unknown field 100, length-delimited: protobuf accepts and ignores the ordinary payload.
    let length = raw.byteLength - 6;
    const header = [0xa2, 0x06];
    while (length >= 0x80) { header.push((length & 0x7f) | 0x80); length >>>= 7; }
    header.push(length);
    raw.set(header);
    const frame = encodeConnectFrame(raw, { compressed: true });
    expect(header).toHaveLength(6);
    const decode = spyOn(compression, "decompressConnectFramePayload");
    const budget = createTestTranslatorBudget();
    const transport = createLiveCursorTransport({
      provider: { adapter: "cursor", baseUrl: "https://cursor.example", apiKey: "fixture", upstreamHttpVersion: "http1.1" },
      fetch: scriptedHttp1Fetch(Array(9).fill(frame), {
        "content-type": "application/connect+proto", "connect-content-encoding": "identity",
      }, 5), translatorBudget: budget, firstFrameTimeoutMs: 2_000,
    });
    const events: CursorServerMessage[] = [];
    let failure: unknown;
    try {
      for await (const event of transport.run({ modelId: "fixture", conversationId: "cursor_identity_cumulative_limit",
        system: [], messages: [{ role: "user", content: "hi" }] })) events.push(event);
    } catch (error) { failure = error; }
    finally { await transport.close?.(); }
    try {
      expect(failure).toMatchObject({ code: "payload_too_large" });
      expect(String(failure)).toContain("33554432 bytes per turn");
      // Eight 4 MiB identity frames fill the 32 MiB allowance; the ninth is refused before any decode.
      expect(decode).toHaveBeenCalledTimes(8);
      expect(events.some(event => event.type === "done")).toBe(false);
    } finally { decode.mockRestore(); }
  });

  test("the live transport stops decoding valid unknown-field frames after its cumulative allowance", async () => {
    const raw = Buffer.alloc(CURSOR_CONNECT_COMPRESSION_RATIO_FLOOR_BYTES, 0x41);
    // Unknown field 100, length-delimited: protobuf accepts and ignores the ordinary payload.
    let length = raw.byteLength - 6;
    const header = [0xa2, 0x06];
    while (length >= 0x80) { header.push((length & 0x7f) | 0x80); length >>>= 7; }
    header.push(length);
    expect(header).toHaveLength(6);
    raw.set(header);
    const frame = encodeConnectFrame(zlib.gzipSync(raw), { compressed: true });
    const decode = spyOn(compression, "decompressConnectFramePayload");
    const budget = createTestTranslatorBudget();
    const transport = createLiveCursorTransport({
      provider: { adapter: "cursor", baseUrl: "https://cursor.example", apiKey: "fixture", upstreamHttpVersion: "http1.1" },
      fetch: scriptedHttp1Fetch(Array(5).fill(frame), {
        "content-type": "application/connect+proto", "connect-content-encoding": "gzip",
      }), translatorBudget: budget, firstFrameTimeoutMs: 2_000,
    });
    const events: CursorServerMessage[] = [];
    let failure: unknown;
    try {
      for await (const event of transport.run({ modelId: "fixture", conversationId: "cursor_cumulative_limit",
        system: [], messages: [{ role: "user", content: "hi" }] })) events.push(event);
    } catch (error) { failure = error; }
    finally { await transport.close?.(); }
    try {
      expect(failure).toMatchObject({ code: "payload_too_large" });
      expect(String(failure)).toContain("33554432 bytes per turn");
      expect(decode).toHaveBeenCalledTimes(4);
      expect(events.some(event => event.type === "done")).toBe(false);
      const deadline = performance.now() + 2_000;
      while (budget.snapshot().currentBytes > 0 && performance.now() < deadline) await Bun.sleep(1);
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally { decode.mockRestore(); }
  });
});
