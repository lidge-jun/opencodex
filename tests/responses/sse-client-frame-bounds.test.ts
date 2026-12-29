import { describe, expect, jest, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import {
  BoundedSseFrameBuffer,
  EMPTY_BYTES,
  joinSseFrameBytes,
  MAX_CLIENT_SSE_FRAME_BYTES,
  SseFrameCountLimitError,
  SseFrameTooLargeError,
} from "../../src/server/sse-frame-buffer";
import { relaySseWithFailedTail } from "../../src/server/relay";
import { decorateReply } from "../../src/server/responses/reply-label-output";
import { pumpResponsesSseToWebSocket, type WsData } from "../../src/server/ws-bridge";
import { fixturePath } from "../helpers/repo-root";

const enc = new TextEncoder();
const dec = new TextDecoder();

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]!);
      else controller.close();
    },
  });
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

describe("client-facing SSE frame bounds", () => {
  test("the byte framer accepts the exact cap and preserves a split delimiter", () => {
    const framer = new BoundedSseFrameBuffer(8);

    expect(framer.feed(enc.encode("1234"))).toEqual([]);
    expect(framer.feed(enc.encode("5678\n"))).toEqual([]);
    const frames = framer.feed(enc.encode("\n"));

    expect(frames).toHaveLength(1);
    expect(dec.decode(frames[0]!.block)).toBe("12345678");
    expect(dec.decode(frames[0]!.delimiter)).toBe("\n\n");
    expect(framer.finish().byteLength).toBe(0);
  });

  test("the byte framer rejects cap + 1 without retaining an oversized tail", () => {
    const framer = new BoundedSseFrameBuffer(8);

    expect(() => framer.feed(enc.encode("123456789"))).toThrow(SseFrameTooLargeError);
    expect(framer.finish().byteLength).toBe(0);
  });

  test("the byte framer preserves a committed Responses terminal before trailing overflow", () => {
    const terminal = enc.encode('data: {"type":"response.completed"}\n\n');
    const oversizedTail = new Uint8Array(65);
    oversizedTail.fill(120);
    const framer = new BoundedSseFrameBuffer(64);

    const frames = framer.feed(concatBytes(terminal, oversizedTail));

    expect(frames).toHaveLength(1);
    expect(dec.decode(frames[0]!.block)).toBe('data: {"type":"response.completed"}');
    expect(framer.finish().byteLength).toBe(0);
  });

  test("delimiter-only input cannot amplify one chunk into unbounded frame objects", () => {
    const framer = new BoundedSseFrameBuffer(4096);

    expect(() => framer.feed(enc.encode("\n\n".repeat(5)))).toThrow(SseFrameCountLimitError);
    expect(framer.finish().byteLength).toBe(0);
  });

  test("fragmented multibyte UTF-8 is decoded only after the complete frame arrives", () => {
    const text = 'data: {"type":"response.created","label":"€"}';
    const bytes = enc.encode(text);
    const euro = enc.encode("€");
    const euroStart = bytes.findIndex((value, index) => (
      value === euro[0]
      && bytes[index + 1] === euro[1]
      && bytes[index + 2] === euro[2]
    ));
    expect(euroStart).toBeGreaterThan(0);

    const framer = new BoundedSseFrameBuffer(1024);
    expect(framer.feed(bytes.slice(0, euroStart + 1))).toEqual([]);
    const remainder = bytes.slice(euroStart + 1);
    const delimiter = enc.encode("\n\n");
    const secondChunk = new Uint8Array(remainder.byteLength + delimiter.byteLength);
    secondChunk.set(remainder, 0);
    secondChunk.set(delimiter, remainder.byteLength);
    const frames = framer.feed(secondChunk);

    expect(frames).toHaveLength(1);
    expect(dec.decode(frames[0]!.block)).toBe(text);
  });

  test("HTTP native relay fails closed instead of retaining an oversized unterminated frame", async () => {
    const upstream = new AbortController();
    const oversized = new Uint8Array(MAX_CLIENT_SSE_FRAME_BYTES + 1);
    oversized.fill(120);
    const relayed = relaySseWithFailedTail(streamFromChunks([oversized]), upstream);

    const text = await new Response(relayed).text();

    expect(text.length).toBeLessThan(2048);
    expect(text).toContain("response.failed");
    expect(text).toContain(`upstream SSE frame exceeded ${MAX_CLIENT_SSE_FRAME_BYTES} bytes`);
    expect(text).toContain("data: [DONE]");
    expect(upstream.signal.aborted).toBe(true);
  });

  test("HTTP relay honours a completed frame before oversized trailing bytes in the same chunk", async () => {
    const terminal = enc.encode(
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1"}}\n\n',
    );
    const oversizedTail = new Uint8Array(MAX_CLIENT_SSE_FRAME_BYTES + 1);
    oversizedTail.fill(120);
    const relayed = relaySseWithFailedTail(
      streamFromChunks([concatBytes(terminal, oversizedTail)]),
      new AbortController(),
    );

    const text = await new Response(relayed).text();

    expect(text).toContain('"type":"response.completed"');
    expect(text).toContain("data: [DONE]");
    expect(text).not.toContain('"type":"response.failed"');
    expect(text).not.toContain("upstream SSE frame exceeded");
  });

  test("HTTP failed-tail cleanup preserves the original failure when finish also overflows", async () => {
    const upstream = new AbortController();
    const nearCapWithAmbiguousTail = new Uint8Array(MAX_CLIENT_SSE_FRAME_BYTES + 1);
    nearCapWithAmbiguousTail.fill(120, 0, MAX_CLIENT_SSE_FRAME_BYTES);
    nearCapWithAmbiguousTail[MAX_CLIENT_SSE_FRAME_BYTES] = 10;
    let reads = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(nearCapWithAmbiguousTail);
          return;
        }
        controller.error(new Error("socket reset after partial frame"));
      },
    });
    const relayed = relaySseWithFailedTail(source, upstream);

    const text = await new Response(relayed).text();

    expect(text.length).toBeLessThan(2048);
    expect(text).toContain("response.failed");
    expect(text).toContain("socket reset after partial frame");
    expect(text).toContain("data: [DONE]");
    expect(upstream.signal.aborted).toBe(true);
  });

  test("WebSocket pump emits one bounded protocol error and cancels upstream on overflow", async () => {
    const sent: string[] = [];
    const terminals: string[] = [];
    let sourceCancelled = false;
    const ws = {
      readyState: 1,
      data: {} as WsData,
      send(message: string) {
        sent.push(message);
        return 1;
      },
    } as unknown as ServerWebSocket<WsData>;
    const oversized = new Uint8Array(MAX_CLIENT_SSE_FRAME_BYTES + 1);
    oversized.fill(120);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversized);
      },
      cancel() {
        sourceCancelled = true;
      },
    });

    await pumpResponsesSseToWebSocket(ws, source, {
      onTerminal: status => terminals.push(status),
    });

    expect(terminals).toEqual(["incomplete"]);
    expect(sent).toHaveLength(1);
    const error = JSON.parse(sent[0]!) as {
      type?: string;
      status?: number;
      error?: { code?: string; message?: string };
    };
    expect(error.type).toBe("error");
    expect(error.status).toBe(502);
    expect(error.error?.code).toBe("websocket_protocol_error");
    expect(error.error?.message).toBe(
      `upstream SSE frame exceeded ${MAX_CLIENT_SSE_FRAME_BYTES} bytes`,
    );
    expect(sourceCancelled).toBe(true);
    expect(ws.data.cancel).toBeUndefined();
  });

  test("WebSocket pump honours a completed frame before oversized trailing bytes in the same chunk", async () => {
    const sent: string[] = [];
    const terminals: string[] = [];
    let sourceCancelled = false;
    const ws = {
      readyState: 1,
      data: {} as WsData,
      send(message: string) {
        sent.push(message);
        return 1;
      },
    } as unknown as ServerWebSocket<WsData>;
    const terminal = enc.encode(
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1"}}\n\n',
    );
    const oversizedTail = new Uint8Array(MAX_CLIENT_SSE_FRAME_BYTES + 1);
    oversizedTail.fill(120);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(concatBytes(terminal, oversizedTail));
      },
      cancel() {
        sourceCancelled = true;
      },
    });

    await pumpResponsesSseToWebSocket(ws, source, {
      onTerminal: status => terminals.push(status),
    });

    expect(terminals).toEqual(["completed"]);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!).type).toBe("response.completed");
    expect(sourceCancelled).toBe(true);
    expect(ws.data.cancel).toBeUndefined();
  });

  test("WebSocket send drops do not trigger a second failing protocol-error send", async () => {
    let sourceCancelled = false;
    let sendCalls = 0;
    const ws = {
      readyState: 1,
      data: {} as WsData,
      send() {
        sendCalls += 1;
        return 0;
      },
    } as unknown as ServerWebSocket<WsData>;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('data: {"type":"response.created"}\n\n'));
      },
      cancel() {
        sourceCancelled = true;
      },
    });

    await expect(pumpResponsesSseToWebSocket(ws, source)).rejects.toThrow("websocket send dropped");

    expect(sendCalls).toBe(1);
    expect(sourceCancelled).toBe(true);
    expect(ws.data.cancel).toBeUndefined();
  });

  test("reusable EMPTY_BYTES constant is returned for zero-length frame buffer operations", () => {
    expect(EMPTY_BYTES.byteLength).toBe(0);
    expect(joinSseFrameBytes([])).toBe(EMPTY_BYTES);
    expect(joinSseFrameBytes([new Uint8Array(0), new Uint8Array(0)])).toBe(EMPTY_BYTES);
    const buffer = new BoundedSseFrameBuffer(1024);
    expect(buffer.finish()).toBe(EMPTY_BYTES);
    expect(buffer.finish()).toBe(EMPTY_BYTES);
  });
});

describe("reply label delivery", () => {
  type Row = Record<string, any>;
  const shapes = JSON.parse(readFileSync(fixturePath("reply-label-wire.json"), "utf8"));
  const label = "\n\n---\n\n\x60JEV Auto · GPT-6.2 Sol · 路由档位 Low\x60";
  const text = "isolated 🌒";
  const part = { type: "output_text", text };
  const reply = { type: "message", id: "m", role: "assistant", status: "completed", phase: "final_answer", content: [part] };
  const at = { item_id: "m", output_index: 0, content_index: 0 };
  const copy = { output: [reply], output_text: text };
  const classified = shapes.neutralLate[0][0];
  const replyStream = (lateEvents: Row[] = [], terminalPatch: Row = {}, finishedItem: Row = reply): Row[] => [
    { type: "response.created", response: { id: "r", model: "target", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...reply, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", ...at, delta: text },
    { type: "response.output_text.done", ...at, text },
    { type: "response.content_part.done", ...at, part },
    { type: "response.output_item.done", output_index: 0, item: finishedItem },
    ...lateEvents,
    { type: "response.completed", response: { id: "r", model: "target", status: "completed", output: [], ...terminalPatch } },
  ].map(e => structuredClone(e));
  const numbered = (rows: Row[]) => rows.map((e, sequence_number) => (e.type === "keepalive" ? e : { ...e, sequence_number }));
  const encode = (rows: Row[], nl = "\n") => rows.map(e => "event: " + e.type + nl + "data: " + JSON.stringify(e) + nl + nl).join("");
  const wire = (late: Row[] = [], done: Row = {}, closed?: Row) => encode(numbered(replyStream(late, done, closed)));
  const parse = (out: string) => out.split(/\r?\n\r?\n/).filter(f => f.includes("data: {")).map(f => JSON.parse(f.slice(f.indexOf("data: ") + 6)) as Row);
  type Options = { type?: string; model?: string | null; excluded?: string; echoes?: string[]; find?: () => string };
  let lookups = 0;
  const decorate = (body: BodyInit, { type = "text/event-stream", model = "target", excluded, echoes, find = () => label }: Options = {}) => {
    const headers = new Headers({ "content-type": type });
    if (model) headers.set("openai-model", model);
    return decorateReply(new Response(body, { headers }), () => (lookups++, find()), excluded ?? null, echoes).text();
  };
  async function labeled(raw: string, options: Options = {}, streamed = text + label) {
    const events = parse(await decorate(raw, options));
    expect(events.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("")).toBe(streamed);
    expect(events.filter(e => e.delta === label)).toHaveLength(1);
    return events;
  }
  async function original(raw: string, options: Options = {}) {
    lookups = 0;
    expect(await decorate(raw, options)).toBe(raw);
    expect(lookups).toBe(0);
  }

  test("JSON bodies other than one successful prose reply keep their bytes", async () => {
    const message = (t = text, extra: Row = {}) => ({ ...reply, content: [{ ...part, text: t }], ...extra });
    const response = (item: Row = message()) =>
      ({ object: "response", id: "r", status: "completed", output: [item], output_text: item.content.map((p: Row) => p.text).join("") });
    const tools = [{ type: "function", name: "t", parameters: { properties: { flagged: { type: "boolean" } } } }];
    const parts = message("first second", { content: [{ ...part, text: "first " }, { ...part, text: "second" }] });
    for (const body of [
      { ...response(), output_text: "conflicting text" }, { ...response(), status: "incomplete" }, { ...response(), error: { message: "error" } },
      response(message("true")), response(message('{"status":"ok"}')), response(message(" [1,2] ")), response(message(text + label)),
      response(message(text, { role: "user" })), response(message(text, { phase: "commentary" })),
      { ...response(), output: [{ type: "function_call" }, message()] }, { ...response(), output: [message(), message()] },
      { ...response(), incomplete_details: { reason: "max_output_tokens" } }, { ...response(parts), output_text: "second" },
      { ...response(message(text, { requires_review: true })), tools }, { ...response(message(text, { blocked: true })), tools },
      { ...response(message(text, { content: [{ ...part, flagged: true }] })), tools },
    ]) await original(JSON.stringify(body), { type: "application/json" });
    for (const body of [{ ...response(message(text, { requires_review: false })), tools }, response(parts)]) {
      const out = JSON.parse(await decorate(JSON.stringify(body), { type: "application/json" }));
      expect([out.output_text, out.output[0].content.at(-1).text]).toEqual([body.output_text + label, body.output[0].content.at(-1).text + label]);
    }
    const body = JSON.stringify(response());
    expect(await decorate(body, { type: "application/json", find: () => { throw Error("injected test failure"); } })).toBe(body);
  });

  test("the terminal must confirm the reply with its own copy or an empty output backed by the stream", async () => {
    const tools = [{ type: "function", name: "t", parameters: { properties: { flagged: { type: "boolean" } } } }];
    const variant = (change: (a: Row[]) => unknown) => { const a = numbered(replyStream([], { ...copy, tools })); change(a); return encode(a); };
    const position = (index: unknown) => (a: Row[]) => { for (const e of a) if (e.output_index === 0) e.output_index = index; };
    for (const change of [(a: Row[]) => (a[6].response.output[0].requires_review = false), a => (a[6].response.output = []), a => a.splice(3, 2),
      a => { position(1)(a); a[6].response.output.unshift({ type: "reasoning", id: "rs", summary: [] }); },
      a => { for (const e of a) delete e.output_index; }] satisfies ((a: Row[]) => unknown)[]) await labeled(variant(change));
    for (const change of [(a: Row[]) => (a[6].response.output[0].requires_review = true), a => (a[6].response.output[0].content[0].flagged = true),
      a => delete a[6].response.output, a => (a[6].response.output = null), a => (a[6].response.output = [{ type: "reasoning", id: "rs", summary: [] }]),
      position(5), position("0"), a => { a.splice(2, 1); a.at(-1)!.response.output = []; }, a => { a.splice(3, 1); a.at(-1)!.response.output = []; },
      a => { a.splice(4, 1); a.at(-1)!.response.output = []; }] satisfies ((a: Row[]) => unknown)[]) await original(variant(change));
    for (const [done, closed] of [[{ model: "other" }], [{ output_text: "different" }], [{ output: null }], [{ status: "incomplete" }], [{ id: "other" }],
      [{ output: [{ ...reply, id: "other" }] }], [{ output: [reply, { type: "function_call" }] }], [{}, { ...reply, content: [{ ...part, text: "different" }] }],
      [{}, { ...reply, content: [part, part] }], [{}, { ...reply, status: "in_progress" }]] as [Row, Row?][]) await original(wire([classified], done, closed));
    const backwards = numbered(replyStream([classified]));
    backwards[6]!.sequence_number = 1;
    await original(encode(backwards));
    const hidden = { type: "reasoning", id: "rs", summary: [], encrypted_content: "sealed" };
    const pair = [{ type: "response.output_item.added", output_index: 1, item: hidden }, { type: "response.output_item.done", output_index: 1, item: hidden }];
    const withHidden = { output: [reply, hidden], output_text: text };
    expect((await labeled(wire(pair, withHidden))).at(-1)!.response.output[1]).toEqual(hidden);
    const { encrypted_content: _, ...preliminary } = hidden;
    const lean = [{ ...pair[0], item: preliminary }, pair[1]!];
    await labeled(wire(lean, withHidden), { excluded: "delta.sequence_number,reasoning.added.encrypted_content" });
    await original(wire(lean, withHidden));
    for (const [late, done] of [[pair, {}], [[pair[0]!], withHidden], [[pair[1]!], withHidden], [pair, { ...withHidden, output: [reply] }],
      [[pair[0]!, { ...pair[1]!, item: { ...hidden, encrypted_content: "other" } }], withHidden], [[{ ...pair[0]!, output_index: 2 }, pair[1]!], withHidden],
      [pair.map(e => ({ ...e, item: { ...hidden, summary: ["visible"] } })), withHidden]] as [Row[], Row][]) await original(wire(late, done));
  });

  test("excluded delta sequence numbers stay excluded and model names that OCX wrote are not a conflict", async () => {
    const rows = numbered(replyStream([classified]));
    delete rows[2]!.sequence_number;
    const events = await labeled(encode(rows), { excluded: "delta.sequence_number" });
    expect(events.filter(e => e.type === "response.output_text.delta").every(e => !Object.hasOwn(e, "sequence_number"))).toBe(true);
    expect(events.at(-1)!.sequence_number).toBe(rows.at(-1)!.sequence_number);
    const named = (created: string, completed: string, late: Row[]) => {
      const a = replyStream(late);
      a[0]!.response.model = created;
      a.at(-1)!.response.model = completed;
      return encode(numbered(a));
    };
    const echoes = ["chain", "the requested model"];
    for (const late of [[], [classified], [shapes.neutralLate[8][0], classified]]) {
      for (const echo of echoes) {
        await labeled(named(echo, echo, late), { echoes });
        await original(named(echo, echo, late));
        await original(named(echo, "other", late), { echoes });
      }
      await original(named("other", "other", late), { echoes });
    }
  });

  test("every part of a multipart reply must stream and close with the finished text at the finished position", async () => {
    const pos = (content_index: number) => ({ item_id: "m", output_index: 0, content_index });
    const parts = [{ ...part, text: "first " }, { ...part, text: "second" }];
    const item = { ...reply, content: parts };
    const closure = (t: string) => ({ type: "response.output_text.done", ...pos(0), text: t });
    const twoParts = (change: (a: Row[]) => unknown = () => {}, done: Row = { output: [item], output_text: "first second" }) => {
      const a: Row[] = replyStream([], done, item);
      a.splice(2, 3, ...structuredClone([{ type: "response.content_part.added", ...pos(0), part: { ...part, text: "" } },
        { type: "response.output_text.delta", ...pos(0), delta: "first " }, closure("first "),
        { type: "response.content_part.done", ...pos(0), part: parts[0] },
        { type: "response.content_part.added", ...pos(1), part: { ...part, text: "" } },
        { type: "response.output_text.delta", ...pos(1), delta: "second" }, { type: "response.output_text.done", ...pos(1), text: "second" },
        { type: "response.content_part.done", ...pos(1), part: parts[1] }]));
      change(a);
      return encode(a.map((e, i) => (e.type === "keepalive" ? e : { sequence_number: i, ...e })));
    };
    for (const raw of [twoParts(), twoParts(a => a.splice(6, 0, { type: "keepalive" })),
      twoParts(a => a.splice(6, 0, { type: "response.metadata", metadata: { type: "safety_buffering" } })),
      twoParts(a => a.splice(3, 1, { ...a[3], delta: "fir" }, { ...a[3], delta: "st " })),
      twoParts().replace(/"sequence_number":\d+,/g, "")]) {
      const events = await labeled(raw, {}, "first second" + label);
      expect(events.at(-1)!.response.output[0].content.map((p: Row) => p.text)).toEqual(["first ", "second" + label]);
      const cut = raw.indexOf("event: response.output_text.done", raw.indexOf('"second"'));
      expect((await decorate(raw)).slice(0, cut)).toBe(raw.slice(0, cut));
    }
    for (const change of [
      (a: Row[]) => (a[4].response_id = "other"), a => (a[5].response_id = "other"), a => (a[5].replayUnsafe = true), a => (a[4].replayUnsafe = "yes"),
      a => (a[5].requires_review = true), a => (a[5].part.flagged = true), a => (a[6].part.flagged = true), a => (a[6].response_id = "other"),
      a => a.splice(6, 0, { type: "response.unknown_event" }), a => a.splice(6, 0, { type: "response.metadata", metadata: { type: "other" } }),
      a => a.splice(6, 0, { type: "codex.response.metadata", headers: { "openai-model": "other" } }),
      a => a.splice(4, 2), a => a.splice(4, 1), a => a.splice(5, 1), a => a.splice(5, 0, structuredClone(a[4])),
      a => (a[3].output_index = a[4].output_index = a[5].output_index = a[6].output_index = 5), a => (a[3].output_index = 5),
      a => a.splice(3, 1, { ...a[3], delta: "fir" }, { ...a[3], delta: "st ", output_index: 5 }),
      a => a.splice(3, 1, { ...a[3], delta: "fir" }, { ...a[3], delta: "st ", item_id: "other" }), a => (a[7].output_index = 5),
      a => (a[3].item_id = a[4].item_id = a[5].item_id = a[6].item_id = "other"), a => (a[4].output_index = 5), a => (a[5].item_id = "other"),
      a => (a[6].content_index = 2), a => (a[6].part = { type: "output_text", text: "x" }), a => (a[5].sequence_number = 1), a => (a[7].sequence_number = 2),
      a => a.splice(3, 1, { ...a[3], delta: "fir" }, { ...closure("fir"), replayUnsafe: true }, { ...a[3], delta: "st " }),
      a => a.splice(3, 1, { ...a[3], delta: "fir" }, closure("fir"), { type: "response.unknown_event" }, { ...a[3], delta: "st " }),
      a => a.splice(3, 0, { ...closure(""), replayUnsafe: true }),
      a => a.splice(6, 0, { type: "response.output_item.added", output_index: 1, item: { ...reply, id: "m2", content: [], status: "in_progress" } }),
      a => a.splice(2, 8), a => (a.splice(7, 1), a.splice(3, 1)),
    ] satisfies ((a: Row[]) => unknown)[]) await original(twoParts(change));
    await labeled(twoParts(), {}, "first second" + label);
    await original(twoParts(() => {}, { output: [] }));
    await original(twoParts(() => {}, { output: [item], output_text: "second" }));
    for (const [delta, closed] of [["WRONG ", "first "], ["first ", "WRONG "], ["WRONG ", "WRONG "]])
      await original(twoParts(a => { a[3].delta = delta; a[4].text = a[5].part.text = closed; }));
    await labeled(twoParts(), {}, "first second" + label);
    const head = "isolated ";
    for (const changed of [[{ type: "response.output_text.delta", ...at, delta: head }, { ...closure(head), item_id: "m" },
      { type: "response.output_text.delta", ...at, delta: text.slice(head.length) }], [{ ...closure(""), item_id: "m" }, replyStream()[2]!]]) {
      const a = replyStream([], copy);
      a.splice(2, 1, ...changed);
      await original(encode(numbered(a)));
    }
    const silent = parse(await decorate(encode(numbered([replyStream()[0]!, replyStream()[5]!, replyStream([], copy).at(-1)!]))));
    expect([silent[1]!.item.content[0].text, silent[2]!.response.output_text]).toEqual([text + label, text + label]);
  });

  test("live deltas pass at once, aborts reach the source and source errors keep held bytes", async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>, aborted = false;
    const reader = decorateReply(new Response(new ReadableStream({ start(c) { source = c; }, cancel() { aborted = true; } }),
      { headers: { "content-type": "text/event-stream" } }), () => label).body!.getReader();
    const rows = numbered(replyStream([], copy));
    const next = async () => new TextDecoder().decode((await reader.read()).value!);
    source.enqueue(Buffer.from(encode(rows.slice(0, 3))));
    expect((await next()) + (await next()) + (await next())).toBe(encode(rows.slice(0, 3)));
    source.enqueue(Buffer.from(encode(rows.slice(3))));
    expect(await next()).toBe(encode([rows[3]!]));
    await reader.cancel();
    expect(aborted).toBe(true);
    const failure = Error("synthetic source failure");
    const failsAfter = (bytes: string) => {
      let sent = false;
      return new ReadableStream<Uint8Array>({ pull(c) { if (sent) return c.error(failure); sent = true; c.enqueue(Buffer.from(bytes)); } });
    };
    for (const [type, sent] of [["text/event-stream", encode(rows.slice(0, 6))], ["text/event-stream", encode(rows)],
      ["text/event-stream", encode(rows.slice(0, 6)) + "event: resp"], ["application/json", '{"object":"response","id":"re']]) {
      const held = decorateReply(new Response(failsAfter(sent!), { headers: { "content-type": type! } }), () => label).body!.getReader();
      let seen = "", error: unknown;
      try { for (let step = await held.read(); !step.done; step = await held.read()) seen += new TextDecoder().decode(step.value); }
      catch (e) { error = e; }
      expect([seen, error]).toEqual([sent, failure]);
    }
  });

  test("closing deadlines wait for the terminal, skip progress messages and release a stalled reply", async () => {
    const progress = { ...reply, id: "p", phase: "commentary" };
    const where = { ...at, item_id: "p" };
    const events = parse(await decorate(encode(numbered([replyStream()[0]!,
      { type: "response.output_item.added", output_index: 0, item: { ...progress, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", ...where, delta: text }, { type: "response.output_text.done", ...where, text },
      { type: "response.output_item.done", output_index: 0, item: progress },
      ...replyStream().slice(1).map(e => (e.type === "response.completed" ? e : { ...e, output_index: 1 }))]))));
    expect(events.filter(e => e.type === "response.output_item.done").map(e => e.item.content[0].text)).toEqual([text, text + label]);
    const rows = numbered(replyStream());
    jest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const out = decorate(new ReadableStream<Uint8Array>({ start(c) { source = c; } }));
      source.enqueue(Buffer.from(encode(rows.slice(0, 6))));
      for (let i = 0; i < 1_000 && jest.getTimerCount() === 0; i++) await Promise.resolve();
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(1_000);
      source.enqueue(Buffer.from(encode(rows.slice(6))));
      source.close();
      expect(await out).toContain(JSON.stringify(label).slice(1, -1));
    } finally {
      jest.useRealTimers();
    }
    const bytes = encode(rows);
    const stalled = decorateReply(new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from(bytes)); } }),
      { headers: { "content-type": "text/event-stream" } }), () => label).body!.getReader();
    let seen = "";
    const start = performance.now();
    while (seen.length < bytes.length) seen += new TextDecoder().decode((await stalled.read()).value!);
    expect(seen).toBe(bytes);
    expect(performance.now() - start).toBeLessThan(4_000);
    await stalled.cancel();
  });
});
