import { expect, test } from "bun:test";
import { desktopRpc, fallbackName } from "../../src/codex/title-recovery-rpc";
import { requestTurnMetadata } from "../../src/server/responses/hard-lock-session-provenance";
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

test("only title recovery tolerates per-send Desktop tracing differences", () => {
  const config = {} as OcxConfig;
  const ctx = { provider: "", model: "", client: "codex_desktop" as const };
  const events: unknown[] = [];
  titleListeners.set(config, event => events.push(event));
  const key = "x-codex-turn-metadata";
  const headers = new Headers({ [key]: JSON.stringify({ ...metadata, sampling_request_id: "wire", predecessor_response_ids: ["a"] }) });
  const send = (frame: string) => {
    const request = { ...body, client_metadata: { [key]: frame } };
    const parsed = requestTurnMetadata(request, headers);
    expect(parsed).toBeNull();
    observeTitleAttempt(config, ctx, request, parsed, headers);
    finishTitleAttempt(ctx, 200);
  };
  send("{");
  for (const diff of [{ thread_id: turnId }, { turn_id: threadId }, { request_kind: "other" }, { subagent_kind: "task" }, { extra: true }]) {
    send(JSON.stringify({ ...metadata, ...diff }));
  }
  expect(events).toEqual([]);
  send(JSON.stringify({ ...metadata, sampling_request_id: "frame", predecessor_response_ids: [] }));
  expect(events).toEqual([candidate]);
});

test("HTTP 200 cannot override a failed or incomplete turn", () => {
  const config = {} as OcxConfig;
  const events: unknown[] = [];
  titleListeners.set(config, event => events.push(event));
  for (const observedTerminalStatus of ["failed", "incomplete", "completed"] as const) {
    const ctx = { provider: "", model: "", client: "codex_desktop" as const, observedTerminalStatus };
    for (const terminal of ["completed", "failed"] as const) {
      events.length = 0;
      observeTitleAttempt(config, ctx, body, metadata, new Headers());
      finishTitleAttempt(ctx, 200, terminal);
      expect(events).toEqual(observedTerminalStatus === "completed" && terminal === "completed" ? [candidate] : []);
    }
  }
});

test("a missing Desktop executable releases the pending RPC", async () => {
  await expect(desktopRpc(new AbortController().signal, async () => {}, "/missing/codex")).rejects.toThrow();
}, 2000);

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
