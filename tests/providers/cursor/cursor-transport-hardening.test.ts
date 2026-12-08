import http2 from "node:http2";
import zlib from "node:zlib";
import { describe, expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import {
  AgentServerMessageSchema,
  InteractionUpdateSchema,
  TextDeltaUpdateSchema,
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
  test("decodes gzip-compressed Connect data and END_STREAM frames", async () => {
    const textMsg = toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, {
      message: {
        case: "interactionUpdate",
        value: create(InteractionUpdateSchema, {
          message: { case: "textDelta", value: create(TextDeltaUpdateSchema, { text: "compressed ok" }) },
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
      encodeConnectFrame(new Uint8Array(zlib.gzipSync(textMsg)), { compressed: true }),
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

    expect(messages).toContainEqual({ type: "text", text: "compressed ok" });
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

  test("decompressConnectFramePayload asynchronously preserves supported codecs and rejects ratio bombs", async () => {
    const ordinary = new TextEncoder().encode("ordinary compressed Cursor frame");
    const codecs = [
      { encoding: "gzip", payload: zlib.gzipSync(ordinary) },
      { encoding: "deflate", payload: zlib.deflateSync(ordinary) },
      { encoding: "br", payload: zlib.brotliCompressSync(ordinary) },
      { encoding: "zstd", payload: zlib.zstdCompressSync(ordinary) },
    ];
    for (const codec of codecs) {
      let completed = false;
      const pending = decompressConnectFramePayload(
        new Uint8Array(codec.payload),
        codec.encoding,
        CURSOR_CONNECT_COMPRESSION_RATIO_FLOOR_BYTES,
      ).then(decoded => {
        completed = true;
        return decoded;
      });
      expect(completed).toBe(false);
      expect(await pending).toEqual(ordinary);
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
    expect(() => connectFrameDecompressionLimit(1, 16 * 1024 * 1024, 0))
      .toThrow(expect.objectContaining({ code: "payload_too_large" }));
  });
});
