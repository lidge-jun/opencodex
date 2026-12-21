/** Real loopback WebSocket fixture for native-client stream recovery checks. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";

export type StreamScenario = "partial-text" | "partial-tool" | "completed-tool" | "cancel" | "active-text";
type WireEvent = Record<string, unknown>;
export interface StreamRequest {
  hash: string;
  connection: number;
  toolOutputs: number;
  model: string;
}
export interface StreamTimelineEvent {
  event: string;
  ms: number;
  [key: string]: unknown;
}
export interface StreamHttpRequest {
  method: string;
  path: string;
  inference: boolean;
}

function prelude(id: string): WireEvent[] {
  return [
    { type: "codex.rate_limits", rate_limits: { primary: { used_percent: 5, window_minutes: 10080 } } },
    { type: "response.created", response: { id, object: "response", status: "in_progress", model: "gpt-5.5", output: [] } },
    { type: "response.in_progress", response: { id, object: "response", status: "in_progress", output: [] } },
  ];
}

function completed(id: string, output: unknown[]): WireEvent {
  return { type: "response.completed", response: { id, object: "response", status: "completed", model: "gpt-5.5", output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } };
}

function textFrames(id: string, text: string, finish: boolean): WireEvent[] {
  const itemId = `msg_${id}`;
  const part = { type: "output_text", text, annotations: [] };
  const item = { id: itemId, type: "message", role: "assistant", status: "completed", content: [part] };
  return [
    ...prelude(id),
    { type: "response.output_item.added", response_id: id, output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", response_id: id, output_index: 0, item_id: itemId, content_index: 0, part: { ...part, text: "" } },
    { type: "response.output_text.delta", response_id: id, output_index: 0, item_id: itemId, content_index: 0, delta: text },
    ...(finish ? [
      { type: "response.output_text.done", response_id: id, output_index: 0, item_id: itemId, content_index: 0, text },
      { type: "response.content_part.done", response_id: id, output_index: 0, item_id: itemId, content_index: 0, part },
      { type: "response.output_item.done", response_id: id, output_index: 0, item },
      completed(id, [item]),
    ] : []),
  ];
}

function toolFrames(id: string, name: string, args: string, finish: boolean): WireEvent[] {
  const itemId = `fc_${id}`;
  const item = { id: itemId, type: "function_call", call_id: "call_stream_fixture", name, arguments: args, status: "completed" };
  return [
    ...prelude(id),
    { type: "response.output_item.added", response_id: id, output_index: 0, item: { ...item, status: "in_progress", arguments: "" } },
    { type: "response.function_call_arguments.delta", response_id: id, output_index: 0, item_id: itemId, delta: finish ? args : args.slice(0, -1) },
    ...(finish ? [
      { type: "response.function_call_arguments.done", response_id: id, output_index: 0, item_id: itemId, arguments: args },
      { type: "response.output_item.done", response_id: id, output_index: 0, item },
      completed(id, [item]),
    ] : []),
  ];
}

function wire(opcode: number, payload: Buffer): Buffer {
  assert(payload.length < 65536, "Fixture output frame exceeds its bounded encoder");
  const header = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length])
    : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 255]);
  return Buffer.concat([header, payload]);
}

/** Use the native request's advertised schema, rather than a legacy OpenCode tool contract. */
function markerTool(body: any, marker: string): { schema: unknown; name: string; args: string } {
  const tools = (Array.isArray(body.tools) ? body.tools : []).map((tool: any) => tool.function ?? tool);
  const tool = tools.find((candidate: any) => candidate.name === "bash" || candidate.name === "shell");
  assert(tool, `No advertised shell tool: ${tools.map((candidate: any) => candidate.name).join(", ")}`);
  const properties = tool.parameters?.properties ?? {};
  assert(properties.command, "Advertised shell tool has no command parameter");
  const quotedMarker = `'${marker.replaceAll("'", "'\"'\"'")}'`;
  const args: Record<string, unknown> = { command: `printf '%s\\n' OCX_TOOL_EXECUTED >> ${quotedMarker}` };
  if (properties.description) args.description = "Append the isolated OCX fixture marker";
  for (const required of tool.parameters?.required ?? []) {
    assert(required in args, `Unsupported required shell parameter: ${required}`);
  }
  return { schema: tool, name: tool.name, args: JSON.stringify(args) };
}

export async function startCommittedStreamUpstream(scenario: StreamScenario, marker: string) {
  const born = Date.now();
  const timeline: StreamTimelineEvent[] = [];
  const requests: StreamRequest[] = [];
  const httpRequests: StreamHttpRequest[] = [];
  const sockets = new Set<Duplex>();
  const fixtureErrors: string[] = [];
  const advertisedTools: unknown[] = [];
  let connectionCount = 0;
  let resolveFirst: () => void = () => undefined;
  const firstRequest = new Promise<void>(resolve => { resolveFirst = resolve; });
  const mark = (event: string, details: Record<string, unknown> = {}) => {
    const entry = { event, ms: Date.now() - born, ...details };
    timeline.push(entry);
    console.log(`OCX_STREAM_EVENT ${JSON.stringify(entry)}`);
  };
  const origin = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.invalid").pathname;
    const captured = { method: req.method ?? "GET", path, inference: /\/(?:responses|chat\/completions)(?:\/|$)/.test(path) };
    httpRequests.push(captured);
    if (captured.inference) {
      // An accidental HTTP fallback must fail the acceptance case, not disappear
      // from its physical-send count behind the ordinary metadata handler.
      fixtureErrors.push(`Unexpected HTTP inference: ${captured.method} ${path}`);
      mark("unexpected-http-inference", captured);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "fixture_error", message: "Unexpected HTTP inference" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url?.includes("/models") ? { models: [{ slug: "gpt-5.5", supported_in_api: true, visibility: "list" }] } : {}));
  });
  origin.on("upgrade", (req, socket, head) => {
    const connection = ++connectionCount;
    let streamTimer: ReturnType<typeof setInterval> | undefined;
    mark("socket-open", { connection });
    sockets.add(socket);
    socket.on("close", () => { clearInterval(streamTimer); sockets.delete(socket); mark("socket-close", { connection }); });
    socket.on("error", () => undefined);
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buffer = Buffer.from(head);
    let number = 0;
    let pingCount = 0;
    const shouldStall = () => scenario !== "cancel" && number === (scenario === "completed-tool" ? 2 : 1);
    const send = (frames: WireEvent[]) => { for (const frame of frames) socket.write(wire(1, Buffer.from(JSON.stringify(frame)))); };
    const parse = () => {
      while (buffer.length >= 2) {
        const opcode = buffer[0]! & 15;
        const masked = !!(buffer[1]! & 128);
        let length = buffer[1]! & 127;
        let offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        if (length === 127) {
          if (buffer.length < 10) return;
          const wide = buffer.readBigUInt64BE(2);
          assert(wide <= 4_000_000n, "Fixture input frame exceeds its bound");
          length = Number(wide); offset = 10;
        }
        if (buffer.length < offset + (masked ? 4 : 0) + length) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
        offset += masked ? 4 : 0;
        const payload = Buffer.from(buffer.subarray(offset, offset + length));
        buffer = buffer.subarray(offset + length);
        if (mask) for (let index = 0; index < length; index++) payload[index] = payload[index]! ^ mask[index % 4]!;
        if (opcode === 9) {
          const answered = ++pingCount === 1 || !shouldStall();
          mark("ping", { connection, request: number, pingCount, answered });
          if (answered) socket.write(wire(10, payload));
          continue;
        }
        if (opcode === 8) { socket.end(wire(8, payload)); continue; }
        if (opcode !== 1) continue;
        const body = JSON.parse(payload.toString());
        if (body.type !== "response.create") continue;
        number = requests.length + 1;
        const captured = { hash: createHash("sha256").update(JSON.stringify(body.input)).digest("hex"), connection,
          toolOutputs: (body.input ?? []).filter((item: any) => item.type === "function_call_output").length, model: body.model };
        requests.push(captured);
        mark("response-create", { request: number, ...captured });
        const id = `response_${number}`;
        if (scenario === "active-text") {
          let count = 1;
          send(textFrames(id, ".", false));
          mark("response-progress", { connection, request: number, count });
          streamTimer = setInterval(() => {
            if (count < 55) {
              count++;
              send([{ type: "response.output_text.delta", response_id: id, output_index: 0, item_id: `msg_${id}`, content_index: 0, delta: "." }]);
              mark("response-progress", { connection, request: number, count });
            } else {
              clearInterval(streamTimer);
              const text = ".".repeat(count) + "OCX_FULL_PATH_OK";
              send([{ type: "response.output_text.delta", response_id: id, output_index: 0, item_id: `msg_${id}`, content_index: 0, delta: "OCX_FULL_PATH_OK" },
                // Emit only the four terminal frames, without another response prelude.
                ...textFrames(id, text, true).slice(-4)]);
              mark("response-completed", { connection, request: number, count });
            }
          }, 1_000);
        } else if (number === 1 && (scenario === "partial-tool" || scenario === "completed-tool")) {
          try {
            const tool = markerTool(body, marker);
            advertisedTools.push(tool.schema);
            send(toolFrames(id, tool.name, tool.args, scenario === "completed-tool"));
          } catch (error) {
            fixtureErrors.push(String(error));
            send(textFrames(id, "OCX_FIXTURE_ERROR", true));
          }
        } else {
          const finish = scenario !== "cancel" && !shouldStall();
          send(textFrames(id, finish ? "OCX_FULL_PATH_OK" : "PARTIAL_TEXT", finish));
        }
        resolveFirst();
      }
    };
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      try { parse(); } catch (error) { fixtureErrors.push(String(error)); socket.destroy(); }
    });
    parse();
  });
  await new Promise<void>(resolve => origin.listen(0, "127.0.0.1", resolve));
  const address = origin.address();
  assert(address && typeof address !== "string");
  return {
    port: address.port, timeline, requests, httpRequests, fixtureErrors, advertisedTools, firstRequest, mark,
    openSockets: () => sockets.size,
    async stop() {
      for (const socket of sockets) socket.destroy();
      origin.closeAllConnections();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    },
  };
}
