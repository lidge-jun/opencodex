import { expect, test } from "bun:test";
import { matchFallback } from "../../src/codex/title-recovery";
import { finishTitleAttempt, observeTitleAttempt, titleListeners } from "../../src/server/title-recovery-events";
import type { OcxConfig } from "../../src/types";

const end = Date.now();
const row = { id: "01234567-abcd-1234-9876-123456789abc", thread_name: "First prompt", updated_at: new Date(end + 10).toISOString() };

test("require one new name, one timeout and matching parent when supplied", () => {
  expect(matchFallback([row], [end], end, row.id)).toEqual(row);
  expect(matchFallback([row], [end], end, "different")).toBeUndefined();
  expect(matchFallback([row], [], end)).toBeUndefined();
  expect(matchFallback([row], [end, end + 1], end)).toBeUndefined();
  expect(matchFallback([row], [end - 300], end)).toBeUndefined();
  expect(matchFallback([row, { ...row, id: "other" }], [end], end)).toBeUndefined();
  expect(matchFallback([row, { ...row, updated_at: new Date(end + 25000).toISOString() }], [end], end)).toBeUndefined();
});

test("reject contradictory identities and emit only one terminal event", () => {
  const config = {} as OcxConfig;
  const ctx = { provider: "", model: "", client: "codex_desktop" as const };
  const events: number[] = [];
  titleListeners.set(config, status => events.push(status));
  const headers = new Headers({ "x-codex-parent-thread-id": row.id });
  observeTitleAttempt(config, ctx, "gpt-6-luna", { parent_thread_id: "other" }, headers);
  finishTitleAttempt(ctx, 499);
  expect(events).toEqual([]);
  observeTitleAttempt(config, ctx, "gpt-6-luna", { parent_thread_id: row.id }, headers);
  finishTitleAttempt(ctx, 499);
  finishTitleAttempt(ctx, 200);
  expect(events).toEqual([499]);
});
