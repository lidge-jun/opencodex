import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { responsesSseToAnthropicSse } from "../../src/claude/outbound";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { deferFinalRequestLogUntilTranslated } from "../../src/server/client-delivery";
import { addFinalRequestLog, getRequestLogEntries, type RequestLogContext } from "../../src/server/request-log";
import { blocksOf, reasoningItems, sendTurn, sseEvents, upstreamTurn, type Step } from "../helpers/native-reasoning-flood";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// Issue #9962: a turn that streams only empty signed thinking blocks is stopped after a fixed run.
// The literal is deliberate: a change to the limit must be a visible decision.
const LIMIT = 256;
const CODE = "empty_reasoning_loop_detected";
const GO = [{ role: "user", content: "go" }];
const empty = (count: number) => reasoningItems(count, count * 3900);

let previousHome: string | undefined;
let home = "";
let releaseSpend: (() => void) | undefined;

beforeAll(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-empty-reasoning-loop-"));
  process.env.OPENCODEX_HOME = home;
  releaseSpend = acquireOwnedSpendHome();
});
afterAll(() => {
  releaseSpend?.();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function replayOf(blocks: unknown[]) {
  return sendTurn([...GO, { role: "assistant", content: blocks }, { role: "user", content: "continue" }], upstreamTurn([{ text: "ok" }]));
}

async function finalRow(requestId: string) {
  for (let i = 0; i < 100 && !getRequestLogEntries().some(row => row.requestId === requestId); i++) await Bun.sleep(5);
  const rows = getRequestLogEntries().filter(row => row.requestId === requestId);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe("valid empty signed thinking blocks", () => {
  test.each([1, 2, LIMIT])("a run of %i is delivered and replays its opaque content unchanged", async count => {
    const reasoning = empty(count);
    const turn = await sendTurn(GO, upstreamTurn([...reasoning, { text: "done" }]));
    const blocks = blocksOf(turn.text);
    expect(blocks.map(block => block.type)).toEqual([...reasoning.map(() => "thinking"), "text"]);
    expect(blocks.slice(0, count).every(block => block.thinking === "" && !!block.signature)).toBe(true);
    expect(sseEvents(turn.text).at(-1)!.type).toBe("message_stop");

    const next = await replayOf(blocks);
    expect(next.status).toBe(200);
    expect(next.wires[0]!.input.filter(item => item.type === "reasoning").map(item => item.encrypted_content))
      .toEqual(reasoning.map(item => item.encrypted_content));
  });

  const progress: Array<[string, Step]> = [
    ["visible text", { text: "still working" }],
    ["a tool call", { call: "Bash" }],
    ["a hosted tool item", { hosted: "code_interpreter_call" }],
    ["a reasoning summary", { id: "rs_summary", type: "reasoning", summary: [{ type: "summary_text", text: "Checking" }], encrypted_content: "gAAAAAsummary" }],
  ];
  test.each(progress)("%s between two full runs starts the count again", async (_name, step) => {
    const turn = await sendTurn(GO, upstreamTurn([...empty(LIMIT), step, ...empty(LIMIT), { text: "done" }]));
    expect(turn.text).not.toContain(CODE);
    expect(sseEvents(turn.text).at(-1)!.type).toBe("message_stop");
    expect(blocksOf(turn.text).filter(block => block.type === "thinking" && !block.thinking).length).toBe(2 * LIMIT);
  });
});

describe("a runaway stream of empty signed thinking blocks", () => {
  test.each([[LIMIT + 1, false], [4388, false], [4388, true]])("of %i items (upstream completes: %p) stops at the limit", async (count, complete) => {
    const upstream = upstreamTurn([{ text: "Looking into it." }, ...empty(count)], complete);
    const requestId = `empty-reasoning-${crypto.randomUUID()}`;
    const turn = await sendTurn(GO, upstream, { requestId });
    const events = sseEvents(turn.text);
    const blocks = blocksOf(turn.text);

    expect(blocks.filter(block => block.type === "thinking").length).toBe(LIMIT);
    expect(blocks[0]).toEqual({ type: "text", text: "Looking into it." });
    // Every opened block is closed, then exactly one terminal error follows and no success.
    expect(events.filter(event => event.type === "content_block_stop").length).toBe(blocks.length);
    expect(events.filter(event => event.type === "error").length).toBe(1);
    expect(events.some(event => event.type === "message_stop")).toBe(false);
    const failure = events.at(-1)!;
    expect(failure).toMatchObject({ type: "error", retryable: false, error: { type: "api_error", code: CODE } });
    expect(failure.error.message).toContain("/model");

    // The relay reads on for a bounded time after its reader leaves. When it then sees the provider
    // complete, the row still reports what this client got.
    if (complete) expect(await finalRow(requestId)).toMatchObject({
      status: 502, errorCode: CODE, closeReason: "terminal", terminalStatus: "failed" });

    const next = await replayOf(blocks);
    expect(next.status).toBe(200);
    expect(next.wires[0]!.input.filter(item => item.type === "reasoning").length).toBe(LIMIT);
  });

  test("a non-streaming client gets one non-retryable error instead of a collected history", async () => {
    const requestId = `empty-reasoning-${crypto.randomUUID()}`;
    const turn = await sendTurn(GO, upstreamTurn(empty(4388)), { stream: false, requestId });
    expect(turn.status).toBe(502);
    expect(turn.headers.get("x-should-retry")).toBe("false");
    expect(JSON.parse(turn.text)).toMatchObject({ type: "error", error: { type: "api_error", code: CODE } });
    expect(turn.text).not.toContain("signature");
    expect(await finalRow(requestId)).toMatchObject({ status: 502, errorCode: CODE });
  });

  test("cancels its source without waiting for the cancellation to finish", async () => {
    let reason: unknown;
    let settled = 0;
    const source = upstreamTurn(empty(4388), false).response.body!.getReader();
    const stuck = new ReadableStream<Uint8Array>({
      async pull(controller) { controller.enqueue((await source.read()).value!); },
      cancel(value) { reason = value; return new Promise<void>(() => {}); },
    });
    const out = responsesSseToAnthropicSse(stuck, "m", { translatorBudget: createTranslatorBudget(), pingIntervalMs: 0,
      nativeReasoningTagFor: () => "tag", onSettled: () => { settled++; },
      onEmptyReasoningLoop: () => { throw new Error("observer failure"); } });
    expect(sseEvents(await new Response(out).text()).at(-1)!.error.code).toBe(CODE);
    expect((reason as { code?: string }).code).toBe(CODE);
    expect(settled).toBe(1);
  });

  test("a turn the translator stopped is not logged as a client cancel", async () => {
    const requestId = `empty-reasoning-${crypto.randomUUID()}`;
    const logCtx = { model: "m", provider: "fixture", errorCode: CODE } as RequestLogContext;
    const settle = deferFinalRequestLogUntilTranslated({ requestId, start: Date.now() }, logCtx);
    settle({ status: 502, meta: { terminalStatus: "failed", closeReason: "terminal" } });
    expect(getRequestLogEntries().some(row => row.requestId === requestId)).toBe(false);
    addFinalRequestLog(requestId, Date.now(), logCtx, 499, { closeReason: "client_cancel" });
    expect(await finalRow(requestId)).toMatchObject({ status: 502, errorCode: CODE, closeReason: "terminal" });
  });

  test("whitespace does not hide a runaway stream", async () => {
    const steps = empty(4388).flatMap((item, index): Step[] => index % 50 === 0 ? [item, { text: "\n" }] : [item]);
    const turn = await sendTurn(GO, upstreamTurn(steps, false));
    expect(turn.text).toContain(CODE);
    expect(blocksOf(turn.text).filter(block => block.type === "thinking").length).toBe(LIMIT);
  });

  test("retrying after repeated runaway turns never reaches the local 413", async () => {
    const messages: unknown[] = [...GO];
    for (let round = 1; round <= 8; round++) {
      const turn = await sendTurn(messages, upstreamTurn(empty(4388), false));
      expect(turn.status).toBe(200);
      expect(turn.wires.length).toBe(1);
      expect(sseEvents(turn.text).at(-1)!.error?.code).toBe(CODE);
      expect(turn.wires[0]!.input.filter(item => item.type === "reasoning").length).toBe((round - 1) * LIMIT);
      messages.push({ role: "assistant", content: blocksOf(turn.text) }, { role: "user", content: "continue" });
    }
  }, 30_000);
});
