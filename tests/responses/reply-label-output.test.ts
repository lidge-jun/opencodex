import { test, expect } from "bun:test";
import { decorateReply as decorate } from "../../src/server/responses/reply-label-output";
import { replyIdentity as identity } from "../../src/server/responses/reply-label-history";

const suffix = "\n\n---\n\n\x60JEV Auto · GPT-6.2 Sol · 路由档位 Low\x60";
const tag = () => suffix;
const t = crypto.randomUUID(),
  u = crypto.randomUUID();
const meta = { thread_id: t, turn_id: u, request_kind: "turn", model: "jev-auto" };
const headers = (m: any = meta, extras: any = {}) =>
  new Headers({
    "x-codex-turn-metadata": JSON.stringify(m),
    "thread-id": t,
    host: "127.0.0.1:45678",
    "content-length": "64",
    "content-type": "application/json",
    ...extras,
  });
test("only Codex Responses with exact thread and parentless user turn", () => {
  const yes = { model: "jev-auto" };
  expect(identity(headers(), yes)).toEqual({ thread: t, turn: u, selector: "jev-auto" });
  expect(
    identity(headers({ ...meta, thread_source: "user", model: "combo/jev-auto" }), {
      model: "combo/jev-auto",
    }),
  ).toEqual({
    thread: t,
    turn: u,
    selector: "combo/jev-auto",
  });
  for (const change of [
    { request_kind: "compact" },
    { thread_source: "thread_title" },
    { thread_id: u },
    { turn_id: t },
    { turn_id: "" },
    { subagent_kind: "review" },
    { parent_thread_id: u },
    { model: "gpt-6.2-sol" },
  ])
    expect(identity(headers({ ...meta, ...change }), yes)).toBeUndefined();
  for (const b of [
    { model: "other" },
    { model: "jev-auto-other" },
    { response_format: "json" },
    { generate: false },
    { text: { format: { type: "json_schema" } } },
    {
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({ ...meta, turn_id: crypto.randomUUID() }) },
    },
  ])
    expect(identity(headers(), { ...yes, ...b })).toBeUndefined();
  for (const name of ["x-openai-subagent", "x-codex-parent-thread-id"])
    expect(identity(headers(meta, { [name]: "x" }), yes)).toBeUndefined();
});

const value = "text 小样 🌙";
const message = (text = value, extra: any = {}) => ({
  type: "message",
  status: "completed",
  role: "assistant",
  phase: "final_answer",
  id: "msg",
  content: [{ type: "output_text", text }],
  ...extra,
});
const response = (item: any = message()) => ({
  object: "response",
  id: "resp",
  status: "completed",
  output: [item],
  output_text: item.content[0].text,
});
function frames(text = value): any[] {
  const item = message(text);
  const pos = { content_index: 0, item_id: item.id, output_index: 0 };
  return [
    { type: "response.created", response: { id: "resp", status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, content: [], status: "in_progress" },
    },
    { type: "response.output_text.delta", ...pos, delta: text },
    { type: "response.output_text.done", ...pos, text },
    { type: "response.content_part.done", ...pos, part: { ...item.content[0] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: response(structuredClone(item)) },
  ].map((v, sequence_number) => ({ ...v, sequence_number }));
}
const encode = (a: any[], nl = "\n") =>
  a.map((e) => "event: " + e.type + nl + "data: " + JSON.stringify(e) + nl + nl).join("");
const hdr = { "content-type": "text/event-stream" };
const sse = (s: string, find = tag) => decorate(new Response(s, { headers: hdr }), find).text();
const json = (r: any, find = tag) => decorate(Response.json(r), find).text();
test("nonstream JSON container, successful prose only, no new response fields", async () => {
  const r = response();
  const result = JSON.parse(await json(r));
  expect(result.output_text).toBe(value + suffix);
  expect(result.output[0].content[0].text).toBe(value + suffix);
  expect(Object.keys(result)).toEqual(Object.keys(r));
  for (const data of [
    { ...r, output_text: "conflicting text" },
    { ...r, status: "incomplete" },
    { ...r, error: { message: "error" } },
    response(message("true")),
    response(message('{"status":"ok"}')),
    response(message(" [1,2] ")),
    response(message(value + suffix)),
    response(message(value, { role: "user" })),
    response(message(value, { phase: "commentary" })),
    { ...r, output: [{ type: "function_call" }, message()] },
    { ...r, output: [message(), message()] },
    { ...r, incomplete_details: { reason: "max_output_tokens" } },
  ])
    expect(JSON.parse(await json(data))).toEqual(data);
  expect(
    JSON.parse(
      await json(r, () => {
        throw Error("injected test failure");
      }),
    ),
  ).toEqual(r);
});
test("arbitrary UTF-8 chunking, CRLF, ordered delta, three done records, snapshot and sentinel", async () => {
  const raw = Buffer.from(encode(frames(), "\r\n") + "data: [DONE]\r\n\r\n");
  for (const stride of [1, 2, 5, 29, 64, 8192]) {
    const input = new ReadableStream({
      start(c) {
        for (let i = 0; i < raw.length; i += stride) c.enqueue(raw.subarray(i, i + stride));
        c.close();
      },
    });
    const out = await decorate(new Response(input, { headers: hdr }), tag).text();
    const events = out
      .split("\r\n")
      .filter((v) => v.startsWith("data: {"))
      .map((v) => JSON.parse(v.slice(6)));
    expect(events.map((e) => e.sequence_number)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(
      events
        .filter((e) => e.type === "response.output_text.delta")
        .map((e) => e.delta)
        .join(""),
    ).toBe(value + suffix);
    expect(events[4].text).toBe(value + suffix);
    expect(events[5].part.text).toBe(value + suffix);
    expect(events[6].item.content[0].text).toBe(value + suffix);
    expect(events[7].response.output_text).toBe(value + suffix);
    expect(events[7].response.output[0].content[0].text).toBe(value + suffix);
    expect(out.endsWith("data: [DONE]\r\n\r\n")).toBe(true);
  }
});
test("do not annotate mismatched items, tool turns, invalid, ambiguous, failed or partial events", async () => {
  for (const mutate of [
    (a: any[]) => a.pop(),
    (a: any[]) => (a[6].response.output_text = "conflicting text"),
    (a: any[]) => { a[0].stream_id = a[6].stream_id = "lane-a"; a[2].stream_id = "lane-b"; },
    (a: any[]) => { a[0].response.model = "other"; a[6].response.model = "target"; },
    (a: any[]) => (a[6].response.id = "wrong"),
    (a: any[]) => (a[6].response.output[0].id = "mismatch"),
    (a: any[]) => (a[6].response.output[0].content[0].text = "mismatch"),
    (a: any[]) => (a[5].item.phase = "commentary"),
    (a: any[]) => (a[2].item_id = "wrong"),
    (a: any[]) => (a[2].delta = "wrong"),
    (a: any[]) => (a[4].content_index = 1),
    (a: any[]) => (a[4].part.text = "wrong"),
    (a: any[]) => a.push(a[6]),
    (a: any[]) => a.unshift({ type: "response.output_item.added", item: { type: "function_call" } }),
    (a: any[]) => a.unshift({ type: "response.output_item.added", item: { type: {} } }),
    (a: any[]) => a.splice(2, 0, { type: "response.output_item.done", item: message("other") }),
    (a: any[]) => (a[6].response.status = "incomplete"),
    (a: any[]) => (a[6].type = "response.failed"),
    (a: any[]) => (a[6].type = "response.cancelled"),
    (a: any[]) => (a[6].type = "error"),
  ]) {
    const a = frames();
    mutate(a);
    const raw = encode(a);
    expect(await sse(raw)).toBe(raw);
  }
  for (const raw of [
    "data: invalid\n\n" + encode(frames()),
    "data: {\n",
    encode(frames('{"json":true}')),
    encode(frames(value + suffix)),
    encode(frames("  ")),
    encode(frames()) + 'event: error\ndata: {"type":"error"}\n\n',
  ])
    expect(await sse(raw)).toBe(raw);
  const raw = encode(frames());
  expect(
    await sse(raw, () => {
      throw Error("missing evidence");
    }),
  ).toBe(raw);
});
test("deltas arrive before terminal, stalled closes pass through, and abort propagates", async () => {
  let ctrl: any,
    aborted = false;
  const raw = new ReadableStream({
    start(c) {
      ctrl = c;
    },
    cancel() {
      aborted = true;
    },
  });
  const reader = decorate(new Response(raw, { headers: hdr }), tag).body!.getReader();
  const a = frames();
  ctrl.enqueue(Buffer.from(encode(a.slice(0, 3))));
  const next = async () => new TextDecoder().decode((await reader.read()).value!);
  expect((await next()) + (await next()) + (await next())).toBe(encode(a.slice(0, 3)));
  ctrl.enqueue(Buffer.from(encode(a.slice(3))));
  expect(await next()).toBe(encode([a[3]]));
  await reader.cancel();
  await Bun.sleep(40);
  expect(aborted).toBe(true);
});
test("oversized closures, encoded responses and failures pass through", async () => {
  const raw = "data: " + "A".repeat(4 * 1024 * 1024 + 1) + "\n\n";
  expect((await sse(raw)) === raw).toBe(true);
  const literal = encode(frames());
  for (const options of [
    { status: 502, headers: hdr },
    { headers: { ...hdr, "content-encoding": "gzip" } },
    { headers: { "content-type": "text/plain" } },
  ]) {
    const original = new Response(literal, options);
    expect(decorate(original, tag) === original).toBe(true);
  }
});

test("idle keepalives are preserved between events without early or repeated label", async () => {
  const ping = ": opencodex keepalive\n\n";
  const data = frames().map((event) => encode([event]));
  const input = ping + data.join(ping) + "data: [DONE]\n\n";
  const text = await sse(input);
  expect(text.split(ping).length).toBe(data.length + 1);
  const stream = text
    .split("\n")
    .filter((s) => s.startsWith("data: {"))
    .map((s) => JSON.parse(s.slice(6)));
  expect(stream.filter((e) => e.delta === suffix)).toHaveLength(1);
  expect(stream.at(-1).response.output_text).toBe(value + suffix);
  expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  expect(await sse(input.slice(0, input.indexOf("event: response.completed")))).not.toContain("JEV Auto");
});
