import { expect, jest, test } from "bun:test";
import { decorateReply } from "../../src/server/responses/reply-label-output";
import { replyIdentity } from "../../src/server/responses/reply-label-history";

// Backend streams interleave control events with the closing frames and finish
// with an empty `output`. Every identifier and category here is synthetic.
type Row = Record<string, any>;
const text = "isolated 🌒", mark = "\n\n---\n\n`synthetic`";
const at = { item_id: "m", output_index: 0, content_index: 0 };
const part = { type: "output_text", text };
const item = { type: "message", id: "m", role: "assistant", status: "completed", phase: "final_answer", content: [part] };
const hidden = { type: "reasoning", id: "rs", summary: [], encrypted_content: "sealed" };
const notice = (metadata: Row, extra: Row = {}) => ({ type: "response.metadata", response_id: "r", metadata, ...extra });
const moderation = (value: Row) => notice({ openai_chatgpt_moderation_metadata: value });
const decision = (value: Row) => moderation({ final_answer_moderation: { item_id: "m", moderated: false, ...value } });
const classified = (flags: Row = { A1: false, "B2+": false }, blocked: unknown = false) => moderation({
  prompt: { classifier: { protection_type: "synthetic", outputs: [{ is_blocked: blocked, results: [{ category_flags: flags }] }] } },
  generation: {}, tool_call: {}, tool_response: {},
});
const quota = { type: "codex.response.metadata", headers: { "openai-model": "target", "x-codex-primary-used-percent": "12.5" } };

function stream(late: Row[] = [], done: Row = {}, closed: Row = item): Row[] {
  const r = { id: "r", model: "target" };
  return structuredClone([
    { type: "response.created", response: { ...r, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", ...at, delta: text },
    { type: "response.output_text.done", ...at, text },
    { type: "response.content_part.done", ...at, part },
    { type: "response.output_item.done", output_index: 0, item: closed },
    ...late,
    { type: "response.completed", response: { ...r, status: "completed", output: [], ...done } },
  ]);
}
// OCX writes keepalives itself, outside the numbered backend events.
const number = (rows: Row[]) => rows.map((e, sequence_number) => e.type === "keepalive" ? e : { ...e, sequence_number });
const encode = (rows: Row[]) => rows.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join("");
async function run(rows: Row[], header: string | null = "target", exclude: string | null = null, echoes?: string[]) {
  const headers = new Headers({ "content-type": "text/event-stream" });
  if (header) headers.set("openai-model", header);
  const bytes = encode(rows);
  let lookups = 0;
  const out = await decorateReply(new Response(bytes, { headers }), () => { lookups++; return mark; }, exclude, echoes).text();
  const events = out.split("\n\n").filter(Boolean).map(f => JSON.parse(f.slice(f.indexOf("data: ") + 6))) as Row[];
  return { same: out === bytes, lookups, events, streamed: events.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("") };
}
async function labeled(rows: Row[], header?: string | null, exclude?: string | null) {
  const result = await run(rows, header, exclude);
  expect(result.streamed).toBe(text + mark);
  expect(result.events.find(e => e.type === "response.output_item.done")!.item.content[0].text).toBe(text + mark);
  return result.events;
}
async function untouched(rows: Row[], header?: string | null) {
  const result = await run(rows, header);
  expect([result.same, result.lookups]).toEqual([true, 0]);
}

const thread = crypto.randomUUID(), session = crypto.randomUUID();
const meta = { request_kind: "turn", thread_id: thread, turn_id: crypto.randomUUID() };
const identify = (headers: Row, extra: Row = {}) => replyIdentity(new Headers({
  "thread-id": thread, "x-codex-turn-metadata": JSON.stringify({ ...meta, ...extra }), ...headers }), { model: "jev-auto" });

test("neutral control events and an empty terminal output keep the label", async () => {
  {
    for (const header of [null, "target"]) {
      const events = await labeled(number(stream()), header);
      expect(events.at(-1)!.response.output).toEqual([]);
      expect(events.map(e => e.sequence_number)).toEqual(events.map((_, i) => i));
    }
  }
  {
    const cases: Row[][] = [
      [classified()], [decision({})], [decision({ display: { version: 1, mode: "show", trustedContacts: "skip" } })],
      [notice({ type: "safety_buffering", reasons: ["policy-check"], use_cases: ["synthetic"] })],
      [notice({ type: "safety_buffering_released" })], [notice({ openai_verification_recommendation: ["synthetic"] })],
      [notice({ guardian: { item_id: "m", requires_review: false }, openai_chatgpt_moderation_metadata: {} })],
      [notice({})], [quota], [{ type: "keepalive" }], [{ type: "response.heartbeat" }],
      [{ type: "codex.rate_limits", rate_limits: { allowed: true, primary: { used_percent: 3, window_minutes: 300 } } }],
      [quota, classified(), { type: "response.heartbeat", replayUnsafe: false }],
      [moderation({ generation: { item_id: "m", classifier: { category_flags: { A1: false } } } })],
    ];
    for (const late of cases) {
      const events = await labeled(number(stream(late)));
      for (const [i, sent] of late.entries()) expect(events[events.length - 1 - late.length + i]).toMatchObject(sent);
      await labeled(number(stream(late, { output: [item], output_text: text })));
    }
  }
});

test("decisions, active flags, unreviewed fields and conflicting event names keep the original bytes", async () => {
  {
    const against = [
      decision({ moderated: true }), decision({ display: { version: 1, mode: "hide", trustedContacts: "skip" } }),
      notice({ guardian: { item_id: "m", requires_review: true } }),
    ];
    for (const n of against) {
      await untouched(number(stream([n])));
      const early = stream();
      early.splice(3, 0, structuredClone(n));
      await untouched(number(early));
    }
    // The same early event about another item is unrelated to this reply.
    const other = stream();
    other.splice(3, 0, decision({ item_id: "other", moderated: true }));
    await labeled(number(other));
  }
  {
    const against = { final_answer_moderation: { item_id: "m", moderated: true } };
    const M = (value: Row) => ({ openai_chatgpt_moderation_metadata: value });
    const place = (n: Row, index = 3) => { const rows = stream(); rows.splice(index, 0, structuredClone(n)); return number(rows); };
    for (const n of [
      notice({ new_field: 1, ...M(against) }), notice({ type: "unfamiliar", ...M(against) }),
      notice(M({ final_answer_moderation: { moderated: true } })), { ...notice(M(against)), extra: 1 },
      { type: "response.metadata", metadata: { guardian: { item_id: "m", requires_review: true } } },
      notice(M({ safety_block: { reason: "x" } })), notice(M({ generation: { is_blocked: true } })),
      notice(M({ generation: { status: "blocked" } })),
      notice({ ...M(against), padding: "x".repeat(70_000) }),
      { ...notice({}), safety_block: { reason: "x" } },
      notice(M({ generation: { item_id: "m", classifier: { category_flags: { A1: true } } } })), classified({ A1: true }),
      ...[true, ["A1"], "A1", null, false].map(flags => notice(M({ generation: { item_id: "m", classifier: { category_flags: flags } } }))),
    ]) await untouched(place(n));
    for (const n of [notice({ new_field: 1 }), notice(M({ prompt: { is_blocked: false } })),
      notice(M({ final_answer_moderation: { item_id: "other", moderated: true } })),
      notice(M({ generation: { item_id: "m", classifier: { category_flags: { A1: false } } } })),
      notice(M({ generation: { item_id: "m", classifier: { category_flags: {} } } })),
      notice(M({ generation: { item_id: "other", classifier: { category_flags: { A1: true } } } }))]) await labeled(place(n));
    const split = stream();
    const half = [{ ...at, delta: "isolated " }, { ...at, delta: text.slice(9) }];
    split.splice(2, 1, { type: "response.output_text.delta", ...half[0] }, { type: "response.output_text.done", ...at, text: "isolated " },
      notice(M(against)), { type: "response.output_text.delta", ...half[1] });
    await untouched(number(split));
  }
  {
    const flags = (v: unknown) => classified({ A1: v });
    for (const late of [
      flags(true), flags("false"), flags(null), flags(0), classified({}, true), classified({}, null), classified({ "bad key": false }),
      moderation({ tool_call: {}, tool_response: { name: "x" }, prompt: {}, generation: {} }), moderation({ tool_call: {} }),
      moderation({ generation: { output_text: "x" } }), moderation({ generation: { retryModel: "x" } }),
      moderation({ generation: { category_flags_x: { A1: true } , blocked: true } }), moderation({ category_flags: { A1: false } }),
      decision({ item_id: "other" }), { ...classified(), response_id: "other" }, notice({ type: "unknown" }), notice({ provider_owned: true }),
      notice({ unknown: true }), { ...classified(), replayUnsafe: true }, { ...classified(), headers: {} },
      { ...quota, headers: { "openai-model": "other" } }, { ...quota, headers: { "x-codex-turn-state": "x" } },
      { type: "response.heartbeat", text: "x" }, { type: "response.private_value" }, { type: "response.output_text.delta", ...at, delta: "x" },
      moderation(Array.from({ length: 12 }).reduce<Row>(child => ({ child }), {})),
      moderation({ generation: { values: Array(1100).fill(0) } }),
      moderation({ generation: { item_id: "m", classifier: { category_flags: { A1: true } } } }),
      ...[true, ["A1"], "A1", null].map(flags => moderation({ generation: { item_id: "m", classifier: { category_flags: flags } } })),
    ]) await untouched(number(stream([late])));
  }
  {
    const bytes = encode(number(stream())).replace("event: response.output_item.done", "event: error");
    const out = await decorateReply(new Response(bytes, { headers: { "content-type": "text/event-stream" } }), () => mark).text();
    expect(out).toBe(bytes);
    // An empty data field is an event to review. Frames without one stay comments.
    const sse = (frame: string) => {
      const rows = encode(number(stream()));
      const at = rows.indexOf("event: response.output_item.done");
      return rows.slice(0, at) + frame + rows.slice(at);
    };
    const decorated = (raw: string) => decorateReply(new Response(raw, { headers: { "content-type": "text/event-stream" } }), () => mark).text();
    for (const frame of ["event: error\ndata:\n\n", "data:\n\n", "event: error\ndata: \n\n"]) expect(await decorated(sse(frame))).toBe(sse(frame));
    for (const frame of [": keepalive\n\n", "event: ping\n\n"]) expect(await decorated(sse(frame))).toContain(JSON.stringify(mark).slice(1, -1));
  }
});

test("an empty output or hidden reasoning never relaxes agreement with the terminal", async () => {
  {
    for (const [done, closed] of [
      [{ model: "other" }], [{ output_text: "different" }], [{ output: null }], [{ status: "incomplete" }], [{ id: "other" }],
      [{ output: [{ ...item, id: "other" }] }], [{ output: [item, { type: "function_call" }] }],
      [{}, { ...item, content: [{ type: "output_text", text: "different" }] }], [{}, { ...item, content: [part, part] }],
      [{}, { ...item, status: "in_progress" }],
    ] as [Row, Row?][]) await untouched(number(stream([classified()], done, closed)));
    const backwards = number(stream([classified()]));
    backwards[6]!.sequence_number = 1;
    await untouched(backwards);
  }
  {
    const pair = [
      { type: "response.output_item.added", output_index: 1, item: hidden },
      { type: "response.output_item.done", output_index: 1, item: hidden },
    ];
    const copy = { output: [item, hidden], output_text: text };
    expect((await labeled(number(stream(pair, copy)))).at(-1)!.response.output[1]).toEqual(hidden);
    // Codex can ask for the preliminary ciphertext to be left out. The final copies still carry it.
    const { encrypted_content: _, ...preliminary } = hidden;
    const lean = [{ ...pair[0], item: preliminary }, pair[1]!];
    await labeled(number(stream(lean, copy)), "target", "delta.sequence_number,reasoning.added.encrypted_content");
    await untouched(number(stream(lean, copy)));
    for (const [late, done] of [
      [pair, {}], [[pair[0]!], copy], [[pair[1]!], copy], [pair, { ...copy, output: [item] }],
      [[pair[0]!, { ...pair[1]!, item: { ...hidden, encrypted_content: "other" } }], copy],
      [[{ ...pair[0]!, output_index: 2 }, pair[1]!], copy], [pair.map(e => ({ ...e, item: { ...hidden, summary: ["visible"] } })), copy],
    ] as [Row[], Row][]) await untouched(number(stream(late, done)));
  }
});

test("excluded sequence numbers and model names that OCX wrote keep the label consistent", async () => {
  {
    const rows = number(stream([classified()]));
    delete rows[2]!.sequence_number;
    const events = await labeled(rows, "target", "delta.sequence_number");
    const deltas = events.filter(e => e.type === "response.output_text.delta");
    expect(deltas.every(e => !Object.hasOwn(e, "sequence_number"))).toBe(true);
    expect(events.at(-1)!.sequence_number).toBe(rows.at(-1)!.sequence_number);
  }
  {
    const named = (created: string, completed: string, late: Row[] = []) => {
      const rows = stream(late);
      rows[0]!.response.model = created;
      rows.at(-1)!.response.model = completed;
      return number(rows);
    };
    const echoes = ["chain", "the requested model"];
    for (const late of [[], [classified()], [quota, classified()]]) {
      for (const echo of echoes) {
        expect((await run(named(echo, echo, late), "target", null, echoes)).streamed).toBe(text + mark);
        // Without knowing the echo, or beside a real disagreement, the original stream stays.
        expect((await run(named(echo, echo, late))).same).toBe(true);
        expect((await run(named(echo, "other", late), "target", null, echoes)).same).toBe(true);
      }
      expect((await run(named("other", "other", late), "target", null, echoes)).same).toBe(true);
    }
  }
});

test("closing deadlines wait for the terminal and release a stalled reply", async () => {
  {
    const progress = { ...item, id: "p", phase: "commentary" };
    const where = { ...at, item_id: "p" };
    const rows = number([
      stream()[0]!,
      { type: "response.output_item.added", output_index: 0, item: { ...progress, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", ...where, delta: text },
      { type: "response.output_text.done", ...where, text },
      { type: "response.output_item.done", output_index: 0, item: progress },
      ...stream().slice(1).map(e => e.type === "response.completed" ? e : { ...e, output_index: 1 }),
    ]);
    const { events } = await run(rows);
    const closed = events.filter(e => e.type === "response.output_item.done");
    expect(closed.map(e => e.item.content[0].text)).toEqual([text, text + mark]);
  }
  {
    const rows = number(stream());
    jest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start(c) { source = c; } });
      const reader = decorateReply(new Response(body, { headers: { "content-type": "text/event-stream" } }), () => mark)
        .body!.getReader();
      let out = "";
      const decoder = new TextDecoder();
      const drained = (async () => {
        for (let step = await reader.read(); !step.done; step = await reader.read()) out += decoder.decode(step.value, { stream: true });
      })();
      source.enqueue(Buffer.from(encode(rows.slice(0, 6))));
      // The finished message is held once its closing deadline is armed.
      for (let i = 0; i < 1_000 && jest.getTimerCount() === 0; i++) await Promise.resolve();
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(1_000);
      source.enqueue(Buffer.from(encode(rows.slice(6))));
      source.close();
      await drained;
      expect(out).toContain(JSON.stringify(mark).slice(1, -1));
    } finally {
      jest.useRealTimers();
    }
  }
  {
    const bytes = encode(number(stream()));
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(Buffer.from(bytes)); } });
    const reader = decorateReply(new Response(body, { headers: { "content-type": "text/event-stream" } }), () => mark).body!.getReader();
    let seen = "";
    const start = performance.now();
    while (seen.length < bytes.length) seen += new TextDecoder().decode((await reader.read()).value!);
    expect(seen).toBe(bytes);
    expect(performance.now() - start).toBeLessThan(4_000);
    await reader.cancel();
  }
});

test("desktop conversations and forked threads are ordinary user turns", () => {
  expect(identify({}, { thread_source: "cloud_threads.create" })?.thread).toBe(thread);
  expect(identify({}, { thread_source: "thread_title" })).toBeUndefined();
  // A fork inherits the session of the thread it was copied from.
  expect(identify({ "session-id": session })?.thread).toBe(thread);
  for (const bad of [{ "session-id": "not-a-uuid" }, { "session-id": session, "x-codex-parent-thread-id": session }])
    expect(identify(bad)).toBeUndefined();
});
