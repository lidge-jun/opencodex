import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blocksOf, reasoningItems, sendTurn, upstreamTurn, withVisibleText } from "../helpers/native-reasoning-flood";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// Issue #9962: upstream streamed thousands of opaque reasoning items, and replaying them returned a local 413.
// claude-empty-reasoning-loop.test.ts covers the bound on one uninterrupted run of such items.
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
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

// 2,132 / 8,260,040 is the reported failing history; 4,388 is the largest reported flood.
test.each([[2132, 8_260_040], [4388, 17_000_312]])("%i opaque reasoning items between visible text stream one block each and replay unchanged", async (count, chars) => {
  const reasoning = reasoningItems(count, chars);
  const steps = withVisibleText(reasoning, 100);
  const texts = steps.length - count;
  const first = await sendTurn([{ role: "user", content: "go" }], upstreamTurn(steps));
  expect(first.status).toBe(200);
  const blocks = blocksOf(first.text);
  const thinking = blocks.filter(block => block.type === "thinking");
  // Two upstream frames per block, as in the report: the translation adds no block of its own.
  expect(first.frames).toBe(2 * count + 3 * texts + 2);
  expect(thinking.length).toBe(count);
  expect(thinking.every(block => block.thinking === "")).toBe(true);
  expect(new Set(thinking.map(block => block.signature)).size).toBe(count);

  // Histories saved before the run limit existed hold every block without a break, so replay that shape too.
  for (const [content, stream] of [[blocks, true], [thinking, true], [thinking, false]] as const) {
    const history = [{ role: "user", content: "go" }, { role: "assistant", content }, { role: "user", content: "continue" }];
    const second = await sendTurn(history, upstreamTurn([{ text: "ok" }]), { stream });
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
  const bare = reasoningItems(500, 5000).map(({ encrypted_content: _blob, ...item }) => item);
  const turn = await sendTurn([{ role: "user", content: "go" }], upstreamTurn([...bare, { text: "ok" }]));
  expect(turn.status).toBe(200);
  expect(blocksOf(turn.text).map(block => block.type)).toEqual(["text"]);
}, 60_000);
