import { handleClaudeMessages } from "../../src/server/claude-messages";
import type { OcxConfig } from "../../src/types";

/**
 * Shared fixture for issue #9962: an OpenAI Responses upstream that streams opaque reasoning items,
 * driven through the real Claude Messages handler with a stubbed `fetch`.
 */
export const FLOOD_MODEL = "fixture/model";
export const floodConfig = { port: 0, defaultProvider: "fixture", claudeCode: { nativePassthrough: false },
  providers: { fixture: { adapter: "openai-responses", baseUrl: "https://offline.invalid/v1", apiKey: "synthetic" } },
} as OcxConfig;

export type Block = { type: string; thinking?: string; signature?: string; text?: string; name?: string };
export type ReasoningItem = { id: string; type: "reasoning"; summary: { type: "summary_text"; text: string }[]; encrypted_content?: string };
export type Step = ReasoningItem | { text: string } | { call: string } | { hosted: string };
type Wire = { input: Array<{ type: string; id?: string; encrypted_content?: string }> };
type Event = { type: string } & Record<string, unknown>;

export function reasoningItems(count: number, totalChars: number): ReasoningItem[] {
  const size = Math.floor(totalChars / count);
  const longer = totalChars - size * count;
  return Array.from({ length: count }, (_, index) => ({ id: `rs_${index}`, type: "reasoning", summary: [],
    encrypted_content: `gAAAAA${index}_`.padEnd(size + (index < longer ? 1 : 0), "e") }));
}

/** Put a visible text message after every `every` items, so the reasoning runs stay short. */
export function withVisibleText(items: ReasoningItem[], every: number): Step[] {
  return items.flatMap((item, index): Step[] => (index + 1) % every === 0 ? [item, { text: "step" }] : [item]);
}

function stepEvents(step: Step, index: number): Event[] {
  if ("text" in step) {
    const id = `msg_${index}`;
    const item = { id, type: "message", status: "completed", role: "assistant",
      content: [{ type: "output_text", text: step.text, annotations: [] }] };
    return [
      { type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: id, output_index: index, content_index: 0, delta: step.text },
      { type: "response.output_item.done", output_index: index, item },
    ];
  }
  if ("call" in step) {
    const item = { id: `fc_${index}`, type: "function_call", call_id: `call_${index}`, name: step.call, arguments: "{}" };
    return [
      { type: "response.output_item.added", output_index: index, item: { ...item, arguments: "" } },
      { type: "response.output_item.done", output_index: index, item },
    ];
  }
  if ("hosted" in step) {
    const item = { id: `ht_${index}`, type: step.hosted, status: "completed" };
    return [{ type: "response.output_item.done", output_index: index, item }];
  }
  return [
    { type: "response.output_item.added", output_index: index, item: { ...step, summary: [], encrypted_content: undefined } },
    ...step.summary.map((part, summary_index) => (
      { type: "response.reasoning_summary_text.delta", item_id: step.id, output_index: index, summary_index, delta: part.text })),
    { type: "response.output_item.done", output_index: index, item: step },
  ];
}

export interface UpstreamTurn { response: Response; frames: number }

/** One upstream turn. With `complete: false` it goes silent after its last step, as the reported turns did. */
export function upstreamTurn(steps: Step[], complete = true): UpstreamTurn {
  const base = { id: "resp_1", object: "response", model: "model", created_at: 1 };
  const events: Event[] = [
    { type: "response.created", response: { ...base, status: "in_progress", output: [] } },
    ...steps.flatMap(stepEvents),
    ...(complete ? [{ type: "response.completed", response: { ...base, status: "completed", output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }] : []),
  ];
  const encoder = new TextEncoder();
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const event = events[next];
      if (event) {
        next++;
        controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
      } else if (complete) controller.close();
      else return new Promise<void>(() => {});
    },
  });
  return { response: new Response(body, { headers: { "content-type": "text/event-stream" } }), frames: events.length };
}

export async function sendTurn(messages: unknown[], turn: UpstreamTurn, options: { stream?: boolean; requestId?: string } = {}) {
  const wires: Wire[] = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body;
    wires.push(JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array)) as Wire);
    return turn.response;
  }) as typeof fetch;
  try {
    const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: FLOOD_MODEL, max_tokens: 16, stream: options.stream ?? true, messages }),
    }), floodConfig, { model: "", provider: "" }, options.requestId ? { requestId: options.requestId, start: Date.now() } : undefined);
    return { status: response.status, headers: response.headers, text: await response.text(), wires, frames: turn.frames };
  } finally { globalThis.fetch = previousFetch; }
}

export function sseEvents(sse: string): Array<Record<string, any>> {
  return sse.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
}

/** The content blocks a client keeps from one stream, in order. */
export function blocksOf(sse: string): Block[] {
  const blocks: Block[] = [];
  for (const event of sseEvents(sse)) {
    if (event.type === "content_block_start") blocks[event.index] = { ...event.content_block };
    const block = blocks[event.index];
    if (event.type !== "content_block_delta" || !block) continue;
    if (event.delta?.type === "signature_delta") block.signature = event.delta.signature;
    if (event.delta?.type === "thinking_delta") block.thinking += event.delta.thinking ?? "";
    if (event.delta?.type === "text_delta") block.text += event.delta.text ?? "";
  }
  return blocks;
}
