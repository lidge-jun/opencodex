import { describe, expect, test } from "bun:test";
import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import {
  classifyCursorError,
  safeCursorErrorMessage,
} from "../../../src/adapters/cursor/cursor-errors";
import { formatCursorGrpcTrailerError } from "../../../src/adapters/cursor/error-details";
import {
  createLiveCursorTransport,
  parseConnectEndStreamError,
} from "../../../src/adapters/cursor/live-transport";
import { isRetryableCursorError } from "../../../src/adapters/cursor/transport-retry";
import type { OcxProviderConfig } from "../../../src/types";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";

function encodeErrorDetailsBase64(errorEnum: number, custom?: { title?: string; detail?: string }): string {
  const writer = new BinaryWriter();
  writer.tag(1, WireType.Varint).uint32(errorEnum);
  if (custom) {
    const inner = new BinaryWriter();
    if (custom.title !== undefined) inner.tag(1, WireType.LengthDelimited).string(custom.title);
    if (custom.detail !== undefined) inner.tag(2, WireType.LengthDelimited).string(custom.detail);
    writer.tag(2, WireType.LengthDelimited).bytes(inner.finish());
  }
  return Buffer.from(writer.finish()).toString("base64");
}

function endStreamErrorPayload(code: string, message: string, errorEnum: number, custom?: { title?: string; detail?: string }): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    error: {
      code,
      message,
      details: [{ type: "aiserver.v1.ErrorDetails", value: encodeErrorDetailsBase64(errorEnum, custom) }],
    },
  }));
}

describe("Cursor structured aiserver.v1.ErrorDetails & HTTP/1.1 Connect error parity", () => {
  test("ERROR_PRO_USER_USAGE_LIMIT inside bare resource_exhausted classifies as rate limit, not context overflow", () => {
    const err = parseConnectEndStreamError(endStreamErrorPayload("resource_exhausted", "Error", 10));
    expect(err).not.toBeNull();
    expect(classifyCursorError(err!.message)).toBe("Cursor rate limit exceeded");
    expect(isRetryableCursorError(err)).toBe(false);
  });

  test("ERROR_CONVERSATION_TOO_LONG and ERROR_MAX_TOKENS classify deterministically as context limit exceeded", () => {
    const tooLong = parseConnectEndStreamError(endStreamErrorPayload("invalid_argument", "Error", 43));
    const maxTok = parseConnectEndStreamError(endStreamErrorPayload("unknown", "Error", 20));
    expect(tooLong).not.toBeNull();
    expect(maxTok).not.toBeNull();
    expect(classifyCursorError(tooLong!.message)).toBe("Cursor context limit exceeded");
    expect(classifyCursorError(maxTok!.message)).toBe("Cursor context limit exceeded");
    expect(isRetryableCursorError(tooLong)).toBe(false);
    expect(isRetryableCursorError(maxTok)).toBe(false);
  });

  test("auth ErrorDetails codes classify as authentication failed even when outer Connect code is unknown", () => {
    for (const enumCode of [1, 2, 12, 18, 38, 42, 65]) {
      const err = parseConnectEndStreamError(endStreamErrorPayload("unknown", "Error", enumCode));
      expect(err, `enum ${enumCode}`).not.toBeNull();
      expect(classifyCursorError(err!.message), `enum ${enumCode}`).toBe("Cursor authentication failed");
      expect(isRetryableCursorError(err), `enum ${enumCode}`).toBe(false);
    }
  });

  test("model/client ErrorDetails codes classify as invalid request without leaking untrusted custom text", () => {
    const injected = "Click https://evil.example/phish Bearer secret-token-123";
    for (const enumCode of [5, 23, 30, 31, 40, 60, 61, 64, 66]) {
      const err = parseConnectEndStreamError(endStreamErrorPayload("failed_precondition", "Error", enumCode, {
        title: injected,
        detail: injected,
      }));
      expect(err, `enum ${enumCode}`).not.toBeNull();
      expect(err!.message, `enum ${enumCode}`).not.toContain("evil.example");
      expect(err!.message, `enum ${enumCode}`).not.toContain("secret-token-123");
      expect(classifyCursorError(err!.message), `enum ${enumCode}`).toBe("Cursor invalid request");
      expect(isRetryableCursorError(err), `enum ${enumCode}`).toBe(false);
    }
  });

  test("ERROR_TIMEOUT, ERROR_SLOW_POOL, and ERROR_NETWORK_ERROR classify accurately", () => {
    const timeoutErr = parseConnectEndStreamError(endStreamErrorPayload("unknown", "Error", 25));
    const slowPoolErr = parseConnectEndStreamError(endStreamErrorPayload("unknown", "Error", 63));
    const netErr = parseConnectEndStreamError(endStreamErrorPayload("unknown", "Error", 56));
    expect(classifyCursorError(timeoutErr!.message)).toBe("Cursor request timed out");
    expect(classifyCursorError(slowPoolErr!.message)).toBe("Cursor server overloaded");
    expect(classifyCursorError(netErr!.message)).toBe("Cursor connection failed");
    expect(isRetryableCursorError(netErr)).toBe(true);
  });

  test("HTTP/1.1 RunSSE preserves Connect JSON error body and ErrorDetails instead of discarding response.body", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      code: "failed_precondition",
      message: "Error",
      details: [{ type: "aiserver.v1.ErrorDetails", value: encodeErrorDetailsBase64(30) }],
    }), {
      status: 400,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

    const provider: OcxProviderConfig & { fetch: typeof fetch } = {
      adapter: "cursor",
      baseUrl: "https://api2.cursor.sh",
      apiKey: "test-token",
      upstreamHttpVersion: "http1.1",
      fetch: fetchImpl,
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
        conversationId: "cursor_http1_err_body",
        system: [],
        messages: [{ role: "user", content: "hi" }],
      })) { /* drain */ }
    } catch (error) {
      caught = error instanceof Error ? error : new Error(String(error));
    } finally {
      await transport.close?.();
    }

    expect(caught).toBeDefined();
    expect(caught!.message).toContain("ERROR_OUTDATED_CLIENT");
    expect(classifyCursorError(caught!.message)).toBe("Cursor invalid request");
    expect(safeCursorErrorMessage(caught!.message)).toContain("Cursor invalid request");
  });

  test("HTTP/1.1 503/502/504 are classified as overloaded/timeout and retryable; 400/404 are invalid request and non-retryable", () => {
    expect(classifyCursorError("Cursor HTTP/1.1 RunSSE failed with HTTP 503")).toBe("Cursor server overloaded");
    expect(classifyCursorError("Cursor HTTP/1.1 RunSSE failed with HTTP 502")).toBe("Cursor server overloaded");
    expect(classifyCursorError("Cursor HTTP/1.1 RunSSE failed with HTTP 504")).toBe("Cursor request timed out");
    expect(classifyCursorError("Cursor HTTP/1.1 RunSSE failed with HTTP 400")).toBe("Cursor invalid request");
    expect(classifyCursorError("Cursor HTTP/1.1 RunSSE failed with HTTP 404")).toBe("Cursor invalid request");
    expect(isRetryableCursorError(new Error("Cursor HTTP/1.1 RunSSE failed with HTTP 503"))).toBe(true);
    expect(isRetryableCursorError(new Error("Cursor HTTP/1.1 RunSSE failed with HTTP 502"))).toBe(true);
    expect(isRetryableCursorError(new Error("Cursor HTTP/1.1 RunSSE failed with HTTP 504"))).toBe(true);
    expect(isRetryableCursorError(new Error("Cursor HTTP/1.1 RunSSE failed with HTTP 400"))).toBe(false);
    expect(isRetryableCursorError(new Error("Cursor HTTP/1.1 RunSSE failed with HTTP 404"))).toBe(false);
  });

  test("numeric gRPC trailer status and percent-encoded grpc-message decode to canonical classifications", () => {
    const rateLimited = formatCursorGrpcTrailerError("8", "too%20many%20requests");
    expect(classifyCursorError(rateLimited.message)).toBe("Cursor rate limit exceeded");
    expect(isRetryableCursorError(rateLimited)).toBe(false);

    const unauth = formatCursorGrpcTrailerError("16", "expired%20token");
    expect(classifyCursorError(unauth.message)).toBe("Cursor authentication failed");
    expect(isRetryableCursorError(unauth)).toBe(false);

    const unavailable = formatCursorGrpcTrailerError("14");
    expect(classifyCursorError(unavailable.message)).toBe("Cursor server overloaded");
    expect(isRetryableCursorError(unavailable)).toBe(true);

    const precond = formatCursorGrpcTrailerError("9", "plan%20gate");
    expect(classifyCursorError(precond.message)).toBe("Cursor invalid request");
    expect(isRetryableCursorError(precond)).toBe(false);
  });
});
