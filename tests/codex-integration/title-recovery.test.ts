import { expect, test } from "bun:test";
import { fallbackName } from "../../src/codex/title-recovery-rpc";
import { finishTitleAttempt, observeTitleAttempt, titleListeners } from "../../src/server/title-recovery-events";
import type { OcxConfig } from "../../src/types";

const threadId = "01234567-abcd-1234-9876-123456789abc";
const turnId = "11234567-abcd-1234-9876-123456789abc";
const excerpt = "First prompt";
const candidate = { threadId, turnId, excerpt };
const metadata = { request_kind: "turn", thread_id: threadId, turn_id: turnId };
const body = { input: [{ role: "user", content: [{ type: "input_text", text: excerpt }] }] };

test("only successful identified desktop requests can schedule a first-turn check", () => {
  const config = {} as OcxConfig;
  const ctx = { provider: "", model: "", client: "codex_desktop" as const };
  const events: unknown[] = [];
  titleListeners.set(config, event => events.push(event));
  for (const invalid of [null, {}, { ...metadata, thread_source: "thread_title" }, { ...metadata, turn_id: undefined }]) {
    observeTitleAttempt(config, ctx, body, invalid, new Headers());
    finishTitleAttempt(ctx, 200);
  }
  observeTitleAttempt(config, ctx, body, metadata, new Headers({ "thread-id": turnId }));
  finishTitleAttempt(ctx, 200);
  observeTitleAttempt(config, ctx, body, metadata, new Headers());
  finishTitleAttempt(ctx, 499);
  expect(events).toEqual([]);
  observeTitleAttempt(config, ctx, body, metadata, new Headers({ "thread-id": threadId }));
  finishTitleAttempt(ctx, 200);
  finishTitleAttempt(ctx, 200);
  expect(events).toEqual([candidate]);
});

test("verify the oldest turn even when prompts are identical", async () => {
  const thread = { id: threadId, source: "vscode", preview: excerpt, name: excerpt, createdAt: Date.now() / 1000 };
  const data = [{ id: turnId, items: [{ type: "userMessage" }] }];
  const call = async (method: string, params: object) => {
    if (method === "thread/turns/list") expect(params).toEqual({ threadId, limit: 1, sortDirection: "asc" });
    return { thread, data };
  };
  expect(await fallbackName(call, candidate)).toBe(excerpt);
  expect(await fallbackName(call, { ...candidate, turnId: "later" })).toBeUndefined();
  expect(await fallbackName(call, { ...candidate, threadId: "other" })).toBeUndefined();
  thread.name = "Manual";
  expect(await fallbackName(call, candidate)).toBeUndefined();
});
