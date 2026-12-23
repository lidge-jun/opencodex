import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// Issue #9962: upstream streamed thousands of opaque reasoning items, and replaying them returned a local 413.
const MODEL = "fixture/model";
const config = { port: 0, defaultProvider: "fixture", claudeCode: { nativePassthrough: false },
  providers: { fixture: { adapter: "openai-responses", baseUrl: "https://offline.invalid/v1", apiKey: "synthetic" } },
} as OcxConfig;
type Block = { type: string; thinking?: string; signature?: string; text?: string };
type Item = { id: string; type: "reasoning"; summary: never[]; encrypted_content?: string };
type Wire = { input: Array<{ type: string; id?: string; encrypted_content?: string }> };

const previousFetch = globalThis.fetch;
let previousHome: string | undefined;
let home = "";
let releaseSpend: (() => void) | undefined;

beforeAll(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-native-flood-"));
  process.env.OPENCODEX_HOME = home;
  releaseSpend = acquireOwnedSpendHome();
});
afterAll(() => {
  releaseSpend?.();
  globalThis.fetch = previousFetch;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function items(count: number, totalChars: number): Item[] {
  const size = Math.floor(totalChars / count);
  const longer = totalChars - size * count;
  return Array.from({ length: count }, (_, index) => ({ id: `rs_${index}`, type: "reasoning", summary: [],
    encrypted_content: `gAAAAA${index}_`.padEnd(size + (index < longer ? 1 : 0), "e") }));
}

/** One upstream turn: an added/done pair per reasoning item, then a short visible answer. */
function upstream(reasoning: Item[]): { response: Response; frames: number } {
  const base = { id: "resp_1", object: "response", model: "model", created_at: 1 };
  const message = { id: "msg_1", type: "message", status: "completed", role: "assistant",
    content: [{ type: "output_text", text: "ok", annotations: [] }] };
  const at = reasoning.length;
  const events: Array<{ type: string } & Record<string, unknown>> = [
    { type: "response.created", response: { ...base, status: "in_progress", output: [] } },
    ...reasoning.flatMap((item, index) => [
      { type: "response.output_item.added", output_index: index, item: { ...item, encrypted_content: undefined } },
      { type: "response.output_item.done", output_index: index, item },
    ]),
    { type: "response.output_item.added", output_index: at, item: { ...message, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", item_id: "msg_1", output_index: at, content_index: 0, delta: "ok" },
    { type: "response.output_item.done", output_index: at, item: message },
    { type: "response.completed", response: { ...base, status: "completed", output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  const encoder = new TextEncoder();
  let next = 0;
  const body = new ReadableStream<Uint8Array>({ pull(controller) {
    const event = events[next++];
    if (event) controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
    else controller.close();
  } });
  return { response: new Response(body, { headers: { "content-type": "text/event-stream" } }), frames: events.length };
}

async function send(messages: unknown[], reasoning: Item[], stream = true) {
  const wires: Wire[] = [];
  const turn = upstream(reasoning);
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body;
    wires.push(JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array)) as Wire);
    return turn.response;
  }) as typeof fetch;
  try {
    const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 16, stream, messages }),
    }), config, { model: "", provider: "" });
    return { status: response.status, text: await response.text(), wires, frames: turn.frames };
  } finally { globalThis.fetch = previousFetch; }
}

function blocksOf(sse: string): Block[] {
  const blocks: Block[] = [];
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const event = JSON.parse(line.slice(6)) as { type: string; index: number; content_block?: Block;
      delta?: { type: string; thinking?: string; signature?: string; text?: string } };
    if (event.type === "content_block_start") blocks[event.index] = { ...event.content_block! };
    const block = blocks[event.index];
    if (event.type !== "content_block_delta" || !block) continue;
    if (event.delta?.type === "signature_delta") block.signature = event.delta.signature;
    if (event.delta?.type === "thinking_delta") block.thinking += event.delta.thinking ?? "";
    if (event.delta?.type === "text_delta") block.text += event.delta.text ?? "";
  }
  return blocks;
}

// 2,132 / 8,260,040 is the reported failing history; 4,388 is the largest reported flood.
test.each([[2132, 8_260_040], [4388, 17_000_312]])("%i opaque reasoning items stream one block each and replay unchanged", async (count, chars) => {
  const reasoning = items(count, chars);
  const first = await send([{ role: "user", content: "go" }], reasoning);
  expect(first.status).toBe(200);
  const blocks = blocksOf(first.text);
  const thinking = blocks.filter(block => block.type === "thinking");
  // Two upstream frames per block, as in the report: the translation adds no block of its own.
  expect(first.frames).toBe(2 * count + 5);
  expect(thinking.length).toBe(count);
  expect(thinking.every(block => block.thinking === "")).toBe(true);
  expect(new Set(thinking.map(block => block.signature)).size).toBe(count);

  const history = [{ role: "user", content: "go" }, { role: "assistant", content: blocks }, { role: "user", content: "continue" }];
  for (const stream of [true, false]) {
    const second = await send(history, [], stream);
    expect(second.status).toBe(200);
    expect(second.wires.length).toBe(1);
    const replayed = second.wires[0]!.input.filter(item => item.type === "reasoning");
    expect(replayed.length).toBe(count);
    // The opaque content returns unchanged; the adapter omits item ids from unstored requests.
    expect(replayed.every((item, index) => item.id === undefined
      && item.encrypted_content === reasoning[index]!.encrypted_content)).toBe(true);
  }
}, 60_000);

test("reasoning items without opaque content or a summary add no thinking block", async () => {
  const bare = items(500, 5000).map(({ encrypted_content: _blob, ...item }) => item);
  const turn = await send([{ role: "user", content: "go" }], bare);
  expect(turn.status).toBe(200);
  expect(blocksOf(turn.text).map(block => block.type)).toEqual(["text"]);
}, 60_000);
