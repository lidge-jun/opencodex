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

const twoParts = () => message(value, { content: ["first ", "second"].map((text) => ({ type: "output_text", text })) });
const partClosure = (text: string) =>
  ({ type: "response.output_text.done", content_index: 0, item_id: "msg", output_index: 0, text });
/** A two-part streamed reply with both part openings, changed by `change` before numbering. */
function twoPartStream(change: (a: any[]) => unknown = () => {}, numbered = true) {
  const at = (content_index: number) => ({ content_index, item_id: "msg", output_index: 0 });
  const empty = () => ({ type: "output_text", text: "" });
  const done = twoParts();
  const a: any[] = [
    { type: "response.created", response: { id: "resp", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...done, content: [], status: "in_progress" } },
    { type: "response.content_part.added", ...at(0), part: empty() },
    { type: "response.output_text.delta", ...at(0), delta: "first " },
    { type: "response.output_text.done", ...at(0), text: "first " },
    { type: "response.content_part.done", ...at(0), part: { type: "output_text", text: "first " } },
    { type: "response.content_part.added", ...at(1), part: empty() },
    { type: "response.output_text.delta", ...at(1), delta: "second" },
    { type: "response.output_text.done", ...at(1), text: "second" },
    { type: "response.content_part.done", ...at(1), part: { type: "output_text", text: "second" } },
    { type: "response.output_item.done", output_index: 0, item: done },
    { type: "response.completed", response: { ...response(structuredClone(done)), output_text: "first second" } },
  ];
  change(a);
  // An explicit sequence number set by a case wins over the position. A keepalive carries only its type.
  return encode(a.map((v, sequence_number) => (v.type === "keepalive" || !numbered ? v : { sequence_number, ...v })));
}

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

test("mismatched, partial, oversized, encoded or failed input keeps the original bytes", async () => {
  {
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
  }
  {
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
  }
});

test("live deltas and keepalives pass through, and aborts and source errors keep held bytes", async () => {
  {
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
    expect(aborted).toBe(true);
  }
  {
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
  }
  {
    const a = frames();
    const failure = Error("synthetic source failure");
    // The source fails on the read after the one that delivered its bytes.
    const failsAfter = (bytes: string) => {
      let sent = false;
      return new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent) return c.error(failure);
          sent = true;
          c.enqueue(Buffer.from(bytes));
        },
      });
    };
    for (const [sent, partial] of [[a.slice(0, 6), ""], [a, ""], [a.slice(0, 6), "event: resp"]] as const) {
      const reader = decorate(new Response(failsAfter(encode(sent) + partial), { headers: hdr }), tag).body!.getReader();
      let seen = "", error: unknown;
      const text = new TextDecoder();
      try {
        for (;;) {
          const step = await reader.read();
          if (step.done) break;
          seen += text.decode(step.value, { stream: true });
        }
      } catch (e) {
        error = e;
      }
      expect(error).toBe(failure);
      expect(seen).toBe(encode(sent) + partial);
    }
    const partial = '{"object":"response","id":"re';
    const reader = decorate(new Response(failsAfter(partial),
      { headers: { "content-type": "application/json" } }), tag).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(partial);
    expect(await reader.read().catch((e) => e)).toBe(failure);
  }
});

test("every part of a multipart reply must stream and close with the finished text", async () => {
  {
    const parts = () => message(value, { content: ["first ", "second"].map((text) => ({ type: "output_text", text })) });
    const whole = { ...response(parts()), output_text: "first second" };
    const result = JSON.parse(await json(whole));
    expect(result.output_text).toBe("first second" + suffix);
    expect(result.output[0].content.map((p: any) => p.text)).toEqual(["first ", "second" + suffix]);
    const conflict = { ...whole, output_text: "second" };
    expect(JSON.parse(await json(conflict))).toEqual(conflict);

    const stream = (top: string, first = "first ", closed = "first ") => {
      const item = parts();
      const at = (content_index: number) => ({ content_index, item_id: item.id, output_index: 0 });
      return encode([
        { type: "response.created", response: { id: "resp", status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
        { type: "response.output_text.delta", ...at(0), delta: first },
        { type: "response.output_text.done", ...at(0), text: closed },
        { type: "response.content_part.done", ...at(0), part: { type: "output_text", text: closed } },
        { type: "response.output_text.delta", ...at(1), delta: "second" },
        { type: "response.output_text.done", ...at(1), text: "second" },
        { type: "response.content_part.done", ...at(1), part: { ...item.content[1] } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { ...response(structuredClone(item)), output_text: top } },
      ].map((v, sequence_number) => ({ ...v, sequence_number })));
    };
    const events = (await sse(stream("first second"))).split("\n").filter((v) => v.startsWith("data: {"))
      .map((v) => JSON.parse(v.slice(6)));
    expect(events.at(-1).response.output_text).toBe("first second" + suffix);
    expect(events.at(-1).response.output[0].content.map((p: any) => p.text)).toEqual(["first ", "second" + suffix]);
    expect(events.at(-2).item.content[1].text).toBe("second" + suffix);
    expect(await sse(stream("second"))).toBe(stream("second"));
    // Every earlier part must have streamed and closed with the finished text.
    for (const raw of [stream("first second", "WRONG "), stream("first second", "first ", "WRONG "),
      stream("first second", "WRONG ", "WRONG ")]) expect(await sse(raw)).toBe(raw);
  }
  {
    const build = twoPartStream;
    const labeled = async (raw: string) => {
      const out = await sse(raw);
      if (out === raw) return false;
      const events = out.split("\n").filter((v) => v.startsWith("data: {")).map((v) => JSON.parse(v.slice(6)));
      const reply = events.at(-1).response.output.find((i: any) => i.id === "msg");
      expect(reply.content.map((p: any) => p.text)).toEqual(["first ", "second" + suffix]);
      expect(events.filter((e) => e.delta === suffix)).toHaveLength(1);
      // Everything up to the last part's closures is forwarded byte for byte.
      const cut = raw.indexOf("event: response.output_text.done", raw.indexOf("second"));
      expect(out.slice(0, cut)).toBe(raw.slice(0, cut));
      return true;
    };
    // A complete multipart stream keeps its label, also with a keepalive or a bare notice between the parts.
    expect(await labeled(build())).toBe(true);
    expect(await labeled(build((a) => a.splice(6, 0, { type: "keepalive" })))).toBe(true);
    expect(await labeled(build((a) => a.splice(6, 0, { type: "response.metadata", metadata: { type: "safety_buffering" } }))))
      .toBe(true);
    const leaked: number[] = [];
    for (const [index, change] of [
      // Identity, decisions and unknown events among the earlier part's closures.
      (a: any[]) => (a[4].response_id = "other"),
      (a: any[]) => (a[5].response_id = "other"),
      (a: any[]) => (a[5].replayUnsafe = true),
      (a: any[]) => (a[4].replayUnsafe = "yes"),
      (a: any[]) => (a[5].requires_review = true),
      (a: any[]) => (a[5].part.flagged = true),
      (a: any[]) => (a[6].part.flagged = true),
      (a: any[]) => (a[6].response_id = "other"),
      (a: any[]) => a.splice(6, 0, { type: "response.unknown_event" }),
      (a: any[]) => a.splice(6, 0, { type: "response.metadata", metadata: { type: "other" } }),
      (a: any[]) => a.splice(6, 0, { type: "codex.response.metadata", headers: { "openai-model": "other" } }),
      // Closure evidence for the earlier part.
      (a: any[]) => a.splice(4, 2),
      (a: any[]) => a.splice(4, 1),
      (a: any[]) => a.splice(5, 1),
      (a: any[]) => a.splice(5, 0, structuredClone(a[4])),
      // The earlier part's position must be the finished item's.
      (a: any[]) => (a[3].output_index = a[4].output_index = a[5].output_index = a[6].output_index = 5),
      (a: any[]) => (a[3].output_index = 5),
      (a: any[]) => a.splice(3, 1, { ...a[3], delta: "fir" }, { ...a[3], delta: "st ", output_index: 5 }),
      (a: any[]) => a.splice(3, 1, { ...a[3], delta: "fir" }, { ...a[3], delta: "st ", item_id: "other" }),
      (a: any[]) => (a[7].output_index = 5),
      (a: any[]) => (a[3].item_id = a[4].item_id = a[5].item_id = a[6].item_id = "other"),
      (a: any[]) => (a[4].output_index = 5),
      (a: any[]) => (a[5].item_id = "other"),
      (a: any[]) => (a[6].content_index = 2),
      (a: any[]) => (a[6].part = { type: "output_text", text: "x" }),
      // Sequence numbers among the released closures must still rise.
      (a: any[]) => (a[5].sequence_number = 1),
      (a: any[]) => (a[7].sequence_number = 2),
      // A closure followed by more text of the same part, or before the first delta.
      (a: any[]) => a.splice(3, 1, { ...a[3], delta: "fir" },
        { ...partClosure("fir"), replayUnsafe: true }, { ...a[3], delta: "st " }),
      (a: any[]) => a.splice(3, 1, { ...a[3], delta: "fir" },
        partClosure("fir"), { type: "response.unknown_event" }, { ...a[3], delta: "st " }),
      (a: any[]) => a.splice(3, 0, { ...partClosure(""), replayUnsafe: true }),
      // Another message opened while closures of this one are held.
      (a: any[]) => a.splice(6, 0, { type: "response.output_item.added", output_index: 1,
        item: { type: "message", role: "assistant", id: "msg2", content: [], status: "in_progress" } }),
    ].entries()) {
      const raw = build(change);
      if ((await sse(raw)) !== raw) leaked.push(index);
    }
    // Each of these keeps the original bytes. The indexes name any case that did not.
    expect(leaked).toEqual([]);
    // A part-0 delta split in two at one position still counts as one streamed part.
    expect(await labeled(build((a) => a.splice(3, 1, { ...a[3], delta: "fir" }, { ...a[3], delta: "st " })))).toBe(true);
    // Without sequence numbers, and after a finished commentary message, the reply keeps its label.
    expect(await labeled(build(() => {}, false))).toBe(true);
    const note = { type: "message", role: "assistant", phase: "commentary", id: "note", status: "completed",
      content: [{ type: "output_text", text: "looking" }] };
    const pos = { item_id: "note", output_index: 0, content_index: 0 };
    expect(await labeled(build((a) => {
      a.splice(1, 0,
        { type: "response.output_item.added", output_index: 0, item: { ...note, content: [], status: "in_progress" } },
        { type: "response.output_text.delta", ...pos, delta: "looking" },
        { type: "response.output_text.done", ...pos, text: "looking" },
        { type: "response.content_part.done", ...pos, part: note.content[0] },
        { type: "response.output_item.done", output_index: 0, item: note });
      for (const e of a.slice(6)) if (e.output_index === 0) e.output_index = 1;
      a.at(-1).response.output.unshift(note);
    }))).toBe(true);
  }
  {
    const a = frames();
    // The streamed text still equals the finished text, so only the held closure decides.
    const head = "text ";
    const split = [{ ...a[2], delta: head }, partClosure(head), { ...a[2], delta: value.slice(head.length) }];
    for (const changed of [
      [...a.slice(0, 2), ...split, ...a.slice(3)],
      [...a.slice(0, 2), partClosure(""), ...a.slice(2)],
    ]) {
      const raw = encode(changed.map((v, sequence_number) => ({ ...v, sequence_number })));
      expect(await sse(raw)).toBe(raw);
    }
    expect(await sse(encode(a))).toContain(JSON.stringify(suffix).slice(1, -1));
  }
  {
    // Streaming has no evidence for the earlier parts, so it stays conservative.
    const silent = twoPartStream((a) => a.splice(2, 8));
    expect(await sse(silent)).toBe(silent);
    const closedOnly = twoPartStream((a) => (a.splice(7, 1), a.splice(3, 1)));
    expect(await sse(closedOnly)).toBe(closedOnly);
    // The JSON body carries every part, so it is compared with its whole text.
    const whole = { ...response(twoParts()), output_text: "first second" };
    expect(JSON.parse(await json(whole)).output_text).toBe("first second" + suffix);
    // A single part that streamed no text still receives its label.
    const single = encode([
      { type: "response.created", response: { id: "resp", status: "in_progress", output: [] } },
      { type: "response.output_item.done", output_index: 0, item: message() },
      { type: "response.completed", response: response() },
    ]);
    expect(await sse(single)).toContain(JSON.stringify(suffix).slice(1, -1));
  }
});

test("decisions and identities on the closing events and the terminal copy keep the original bytes", async () => {
  {
    const labeled = (s: string) => s.includes(JSON.stringify(suffix).slice(1, -1));
    // Request echoes such as tool schemas are not decisions about the reply.
    const tools = [{ type: "function", name: "t", parameters: { properties: { flagged: { type: "boolean" } } } }];
    const body = (extra: any = {}, part: any = {}) => {
      const item = message(value, extra);
      Object.assign(item.content[0], part);
      return { ...response(item), tools };
    };
    const stream = (change: (a: any[]) => unknown = () => {}) => {
      const a = frames();
      a[6].response.tools = tools;
      change(a);
      return encode(a);
    };
    const cases: [string, () => Promise<[string, string]>, boolean][] = [
      // JSON: only the selected final message is read for decisions.
      ["json clean", async () => { const b = JSON.stringify(body()); return [b, await json(JSON.parse(b))]; }, true],
      ["json requires_review false", async () => { const b = JSON.stringify(body({ requires_review: false })); return [b, await json(JSON.parse(b))]; }, true],
      ["json requires_review true", async () => { const b = JSON.stringify(body({ requires_review: true })); return [b, await json(JSON.parse(b))]; }, false],
      ["json blocked item", async () => { const b = JSON.stringify(body({ blocked: true })); return [b, await json(JSON.parse(b))]; }, false],
      ["json flagged part", async () => { const b = JSON.stringify(body({}, { flagged: true })); return [b, await json(JSON.parse(b))]; }, false],
      // SSE: the terminal's copy is read the same way, even when the streamed item was clean.
      ["sse clean", async () => { const s = stream(); return [s, await sse(s)]; }, true],
      ["sse copy requires_review false", async () => { const s = stream((a) => (a[6].response.output[0].requires_review = false)); return [s, await sse(s)]; }, true],
      ["sse copy requires_review true", async () => { const s = stream((a) => (a[6].response.output[0].requires_review = true)); return [s, await sse(s)]; }, false],
      ["sse copy flagged part", async () => { const s = stream((a) => (a[6].response.output[0].content[0].flagged = true)); return [s, await sse(s)]; }, false],
      // The terminal must confirm the reply with a copy or the backend's explicitly empty output.
      ["sse output missing", async () => { const s = stream((a) => delete a[6].response.output); return [s, await sse(s)]; }, false],
      ["sse output null", async () => { const s = stream((a) => (a[6].response.output = null)); return [s, await sse(s)]; }, false],
      ["sse reasoning-only output", async () => { const s = stream((a) => (a[6].response.output = [{ type: "reasoning", id: "rs", summary: [] }])); return [s, await sse(s)]; }, false],
      ["sse empty output", async () => { const s = stream((a) => (a[6].response.output = [])); return [s, await sse(s)]; }, true],
      // The copy sits where the stream placed the message, after any earlier item.
      ["sse copy at a later stated position", async () => {
        const s = stream((a) => {
          for (const e of a) if (e.output_index === 0) e.output_index = 1;
          a[6].response.output.unshift({ type: "reasoning", id: "rs", summary: [] });
        });
        return [s, await sse(s)];
      }, true],
      ["sse copy at another position", async () => {
        const s = stream((a) => { for (const e of a) if (e.output_index === 0) e.output_index = 5; });
        return [s, await sse(s)];
      }, false],
      ["sse copy at a string position", async () => {
        const s = stream((a) => { for (const e of a) if (e.output_index === 0) e.output_index = "0"; });
        return [s, await sse(s)];
      }, false],
      ["sse copy without stated positions", async () => {
        const s = stream((a) => { for (const e of a) delete e.output_index; });
        return [s, await sse(s)];
      }, true],
      // An empty output needs the delta and both closures of the single part.
      ["sse empty output without deltas", async () => {
        const s = stream((a) => (a.splice(2, 1), (a.at(-1).response.output = [])));
        return [s, await sse(s)];
      }, false],
      ["sse empty output without text closure", async () => {
        const s = stream((a) => (a.splice(3, 1), (a.at(-1).response.output = [])));
        return [s, await sse(s)];
      }, false],
      ["sse empty output without part closure", async () => {
        const s = stream((a) => (a.splice(4, 1), (a.at(-1).response.output = [])));
        return [s, await sse(s)];
      }, false],
      ["sse copy without closures", async () => {
        const s = stream((a) => a.splice(3, 2));
        return [s, await sse(s)];
      }, true],
      // An empty output confirms only one streamed part, so a multipart reply keeps its bytes.
      ["sse multipart empty output", async () => {
        const s = twoPartStream((a) => (a.at(-1).response.output = []));
        return [s, await sse(s)];
      }, false],
    ];
    const wrong: string[] = [];
    for (const [name, run, label] of cases) {
      const [input, out] = await run();
      if (label ? !labeled(out) : out !== input) wrong.push(name);
    }
    // Names any case whose label or bytes did not come out as expected.
    expect(wrong).toEqual([]);
  }
  {
    for (const mutate of [
      (a: any[]) => (a[3].response_id = "other"),
      (a: any[]) => (a[5].response_id = "other"),
      (a: any[]) => (a[5].replayUnsafe = true),
      (a: any[]) => (a[5].requires_review = true),
      (a: any[]) => (a[4].part.flagged = true),
      (a: any[]) => (a[6].response_id = "other"),
      (a: any[]) => { a.splice(5, 0, ...a.splice(3, 1)); a.forEach((e, i) => (e.sequence_number = i)); },
      (a: any[]) => { a.splice(5, 0, ...a.splice(4, 1)); a.forEach((e, i) => (e.sequence_number = i)); },
    ]) {
      const a = frames();
      mutate(a);
      const raw = encode(a);
      expect(await sse(raw)).toBe(raw);
    }
    // Ordinary extra fields and a matching identity do not suppress the label.
    const a = frames();
    a[3].logprobs = [];
    a[3].response_id = a[5].response_id = "resp";
    a[5].replayUnsafe = false;
    a[6].response.tools = Array.from({ length: 5000 }, (_, i) => ({ type: "function", name: "t" + i }));
    expect(await sse(encode(a))).toContain(JSON.stringify(suffix).slice(1, -1));
  }
});
