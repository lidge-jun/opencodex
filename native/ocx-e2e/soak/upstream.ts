import http from "node:http";
import type { Socket } from "node:net";
import { assertSafePort } from "../drive/guards";
import { allocateLoopbackPort } from "../drive/loopback";

export interface SoakUpstreamOptions {
  port?: number;
  chunksPerResponse?: number;
  firstByteDelayMs?: number;
  chunkDelayMs?: number;
  malformedSseMode?: "none" | "truncated" | "invalid-json" | "split-utf8" | "binary-garbage" | "comment-flood" | "double-terminal";
}

export interface SoakUpstreamStats {
  totalRequests: number;
  responsesRequests: number;
  totalRequestBytes: number;
  activeRequests: number;
  openSockets: number;
}

export interface SoakUpstreamHandle {
  port: number;
  baseUrl: string;
  setBehavior: (patch: Partial<Pick<SoakUpstreamOptions, "chunksPerResponse" | "firstByteDelayMs" | "chunkDelayMs" | "malformedSseMode">>) => void;
  stats: () => SoakUpstreamStats;
  drainSockets: (timeoutMs?: number) => Promise<number>;
  close: () => Promise<void>;
}

function buildSseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function writeMalformedSse(res: http.ServerResponse, mode: NonNullable<SoakUpstreamOptions["malformedSseMode"]>): Promise<void> {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
  if (mode === "truncated") {
    res.write(buildSseFrame("response.created", { type: "response.created", response: { id: "resp_bad_trunc", status: "in_progress", output: [] } }));
    res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial');
    res.end();
    return;
  }
  if (mode === "invalid-json") {
    res.write("event: response.output_text.delta\ndata: {not-valid-json\n\n");
    res.write("data: {{{broken\n\n");
    res.write(buildSseFrame("response.completed", { type: "response.completed", response: { id: "resp_bad_json", status: "completed", output: [] } }));
    res.end("data: [DONE]\n\n");
    return;
  }
  if (mode === "split-utf8") {
    const raw = Buffer.from(
      buildSseFrame("response.output_text.delta", { type: "response.output_text.delta", delta: "한글🚀" })
      + buildSseFrame("response.completed", { type: "response.completed", response: { id: "resp_utf8", status: "completed", output: [] } })
      + "data: [DONE]\n\n",
      "utf8",
    );
    for (let i = 0; i < raw.length; i += 2) {
      res.write(raw.subarray(i, Math.min(raw.length, i + 2)));
    }
    res.end();
    return;
  }
  if (mode === "binary-garbage") {
    res.write(Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80, 0xc0, 0x0a, 0x0a]));
    res.end();
    return;
  }
  if (mode === "comment-flood") {
    const comment = ":" + "c".repeat(1024) + "\n";
    for (let i = 0; i < 64; i++) res.write(comment);
    res.write(buildSseFrame("response.completed", { type: "response.completed", response: { id: "resp_comment", status: "completed", output: [] } }));
    res.end("data: [DONE]\n\n");
    return;
  }
  res.write(buildSseFrame("response.completed", { type: "response.completed", response: { id: "resp_dbl", status: "completed", output: [] } }));
  res.write(buildSseFrame("response.completed", { type: "response.completed", response: { id: "resp_dbl", status: "completed", output: [] } }));
  res.end("data: [DONE]\n\n");
}

/**
 * Discarding loopback HTTP upstream for soak, image-flood, and malformed SSE runs.
 * Streams bodies without retaining request payloads so multi-MiB floods stay bounded.
 */
export async function startSoakUpstream(options: SoakUpstreamOptions = {}): Promise<SoakUpstreamHandle> {
  const port = assertSafePort(options.port ?? (await allocateLoopbackPort()));
  const behavior = {
    chunksPerResponse: options.chunksPerResponse ?? 4,
    firstByteDelayMs: options.firstByteDelayMs ?? 0,
    chunkDelayMs: options.chunkDelayMs ?? 0,
    malformedSseMode: options.malformedSseMode ?? "none",
  };

  let totalRequests = 0;
  let responsesRequests = 0;
  let totalRequestBytes = 0;
  let activeRequests = 0;
  let reqSeq = 0;
  const sockets = new Set<Socket>();

  const server = http.createServer((req, res) => {
    totalRequests++;
    activeRequests++;
    let done = false;
    const finishActive = () => {
      if (done) return;
      done = true;
      activeRequests = Math.max(0, activeRequests - 1);
    };
    res.once("close", finishActive);
    res.once("finish", finishActive);

    const url = req.url ?? "/";
    req.on("data", (chunk: Buffer) => {
      totalRequestBytes += chunk.byteLength;
    });
    req.on("error", finishActive);

    req.on("end", async () => {
      try {
        if (req.method === "GET" && /\/v1\/models(?:\?|$)/.test(url)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [{ id: "m1", object: "model" }] }));
          return;
        }
        if (req.method !== "POST" || !/\/v1\/responses(?:\?|$)/.test(url)) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "unknown soak upstream path" } }));
          return;
        }
        responsesRequests++;
        const id = `resp_soak_${++reqSeq}`;
        if (behavior.firstByteDelayMs > 0) {
          await Bun.sleep(behavior.firstByteDelayMs);
        }
        if (res.destroyed || req.destroyed) return;
        if (behavior.malformedSseMode !== "none") {
          await writeMalformedSse(res, behavior.malformedSseMode);
          return;
        }

        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
        res.write(buildSseFrame("response.created", { type: "response.created", response: { id, status: "in_progress", output: [] } }));
        res.write(buildSseFrame("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: `msg_${reqSeq}`, type: "message", role: "assistant", content: [] },
        }));
        const chunks = Math.max(1, behavior.chunksPerResponse);
        for (let i = 0; i < chunks; i++) {
          if (res.destroyed || req.destroyed) return;
          res.write(buildSseFrame("response.output_text.delta", {
            type: "response.output_text.delta",
            item_id: `msg_${reqSeq}`,
            delta: i === 0 ? "ok" : `-c${i}`,
          }));
          if (behavior.chunkDelayMs > 0) await Bun.sleep(behavior.chunkDelayMs);
        }
        if (res.destroyed || req.destroyed) return;
        res.write(buildSseFrame("response.completed", {
          type: "response.completed",
          response: {
            id,
            status: "completed",
            output: [],
            usage: { input_tokens: 16, output_tokens: chunks * 2, total_tokens: 16 + chunks * 2 },
          },
        }));
        res.end("data: [DONE]\n\n");
      } catch {
        if (!res.destroyed) res.destroy();
      }
    });
  });

  server.keepAliveTimeout = 500;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  let closed = false;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    setBehavior(patch) {
      Object.assign(behavior, patch);
    },
    stats: () => ({
      totalRequests,
      responsesRequests,
      totalRequestBytes,
      activeRequests,
      openSockets: sockets.size,
    }),
    async drainSockets(timeoutMs = 1_000) {
      const deadline = performance.now() + timeoutMs;
      while (sockets.size > 0 && performance.now() < deadline) {
        await Bun.sleep(20);
      }
      return sockets.size;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
