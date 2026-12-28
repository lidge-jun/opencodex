import http from "node:http";
import https from "node:https";
import { localSimulator } from "../sim/server";
import { normalizeMediaType } from "./comparator";
import { createSseSpecParser } from "./sse-spec-parser";
import type { SseEvent, TurnTrace } from "./types";

export function httpRequestJson(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {},
): Promise<{ status: number; headers: Record<string, string>; text: string; json: unknown }> {
  const url = new URL(urlStr);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Promise.reject(new Error(`Unsupported URL scheme ${JSON.stringify(url.protocol)} for ${urlStr}`));
  }
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const defaultPort = isHttps ? 443 : 80;
  const timeoutMs = Math.max(1, opts.timeoutMs ?? 15_000);
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const reqHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
  if (bodyStr !== undefined) {
    reqHeaders["content-type"] = "application/json";
    reqHeaders["content-length"] = String(Buffer.byteLength(bodyStr));
  }

  return new Promise((resolveRes, reject) => {
    let settled = false;
    let resEnded = false;
    let activeRes: http.IncomingMessage | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };
    const settleResolve = (val: { status: number; headers: Record<string, string>; text: string; json: unknown }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveRes(val);
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = transport.request(
      {
        hostname: url.hostname,
        port: Number(url.port || defaultPort),
        path: url.pathname + url.search,
        method: opts.method ?? "GET",
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        activeRes = res;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          resEnded = true;
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers[k.toLowerCase()] = v;
            else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
          }
          settleResolve({ status: res.statusCode ?? 0, headers, text, json });
        });
        res.on("close", () => {
          if (!resEnded && !settled) {
            settleReject(new Error(`HTTP response closed prematurely on ${opts.method ?? "GET"} ${urlStr}`));
          }
        });
        res.on("error", (err) => settleReject(err));
      },
    );

    deadlineTimer = setTimeout(() => {
      const err = new Error(`HTTP deadline exceeded (${timeoutMs}ms) on ${opts.method ?? "GET"} ${urlStr}`);
      activeRes?.destroy(err);
      req.destroy(err);
      settleReject(err);
    }, timeoutMs);

    req.on("timeout", () => {
      const err = new Error(`HTTP timeout on ${opts.method ?? "GET"} ${urlStr}`);
      activeRes?.destroy(err);
      req.destroy(err);
      settleReject(err);
    });
    req.on("error", (err) => settleReject(err));
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

export async function releaseUpstreamGate(upstreamBaseUrl: string, gate: string): Promise<void> {
  const local = localSimulator(upstreamBaseUrl);
  if (local) { local.release(gate); return; }
  const res = await httpRequestJson(`${upstreamBaseUrl}/control/release`, {
    method: "POST",
    body: { gate },
    timeoutMs: 5_000,
  });
  if (res.status !== 200) {
    throw new Error(`POST /control/release(${gate}) failed: HTTP ${res.status} ${res.text}`);
  }
}

interface StreamingRequestOptions {
  engineBaseUrl: string;
  body: Record<string, unknown>;
  turnIndex: number;
  model: string;
  timeoutMs?: number;
  onHead?: () => void;
  /** Called synchronously as each SSE event is parsed during live streaming. */
  onEvent?: (ev: SseEvent, controls: { abortClient: () => void }) => void;
}

export function sendResponsesRequest(opts: StreamingRequestOptions): Promise<TurnTrace> {
  const url = new URL(`${opts.engineBaseUrl}/v1/responses`);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Promise.reject(new Error(`Unsupported engine URL scheme ${JSON.stringify(url.protocol)}`));
  }
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const defaultPort = isHttps ? 443 : 80;
  const timeoutMs = Math.max(1, opts.timeoutMs ?? 20_000);
  const payloadStr = JSON.stringify(opts.body);
  const startedAt = Date.now();

  return new Promise((resolveTrace) => {
    let status = 0;
    let contentType: string | null = null;
    let headers: Record<string, string> = {};
    let isSse = false;
    let abortedByClient = false;
    let clientAbortedAtMs: number | null = null;
    let networkError: string | null = null;
    let settled = false;
    let statusLine: string | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const sseParser = createSseSpecParser();
    const rawChunks: Buffer[] = [];

    const finishTrace = () => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      const rawBody = Buffer.concat(rawChunks);
      const rawBodyText = rawBody.toString("utf8");
      let jsonBody: Record<string, unknown> | null = null;
      if (!isSse && rawBodyText.trim().length > 0) {
        try {
          const parsed: unknown = JSON.parse(rawBodyText);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            jsonBody = parsed as Record<string, unknown>;
          }
        } catch {
          jsonBody = null;
        }
      }
      resolveTrace({
        turnIndex: opts.turnIndex, statusLine,
        model: opts.model,
        status,
        contentType,
        headers,
        sse: isSse ? sseParser.finish() : null,
        jsonBody,
        rawBodyText,
        rawBodyBase64: rawBody.toString("base64"),
        firstDeltaBeforeRelease: null,
        abortedByClient,
        clientAbortedAtMs,
        abortPropagationMs: null,
        networkError,
        elapsedMs: Date.now() - startedAt,
      });
    };

    let req!: http.ClientRequest;
    const abortClient = () => {
      if (abortedByClient) return;
      abortedByClient = true;
      clientAbortedAtMs = Date.now();
      activeRes?.destroy();
      req.destroy();
      finishTrace();
    };

    req = transport.request(
      {
        hostname: url.hostname,
        port: Number(url.port || defaultPort),
        path: url.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          "content-length": String(Buffer.byteLength(payloadStr)),
        },
        timeout: timeoutMs,
      },
      (res) => {
        activeRes = res;
        opts.onHead?.();
        status = res.statusCode ?? 0;
        statusLine = "HTTP/" + res.httpVersion + " " + status + " " + (res.statusMessage ?? "");
        headers = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") headers[k.toLowerCase()] = v;
          else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
        }
        contentType = headers["content-type"] ?? null;
        isSse = normalizeMediaType(contentType) === "text/event-stream";

        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          rawChunks.push(buf);
          if (isSse) {
            sseParser.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), (ev) => {
              opts.onEvent?.(ev, { abortClient });
              if (abortedByClient || settled) return false;
            });
          }
        });

        res.on("end", () => {
          finishTrace();
        });

        res.on("close", () => {
          finishTrace();
        });

        res.on("error", (err) => {
          if (!abortedByClient) {
            networkError = err.message;
          }
          finishTrace();
        });
      },
    );

    deadlineTimer = setTimeout(() => {
      if (settled) return;
      networkError = `request deadline exceeded after ${timeoutMs}ms`;
      activeRes?.destroy();
      req.destroy();
      finishTrace();
    }, timeoutMs);

    req.on("timeout", () => {
      if (settled) return;
      networkError = `request timeout after ${timeoutMs}ms`;
      activeRes?.destroy();
      req.destroy();
      finishTrace();
    });

    req.on("error", (err) => {
      if (!abortedByClient && networkError === null) {
        networkError = err.message;
      }
      finishTrace();
    });

    req.write(payloadStr);
    req.end();
  });
}
