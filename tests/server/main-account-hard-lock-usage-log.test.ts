import { expect, test } from "bun:test";
import { CodexMainAccountHardLockError, cooldownErrorResponse } from "../../src/codex/auth-context";
import { mapCodexAuthContextErrorToResponse } from "../../src/server/responses/codex-auth-error";
import { responseWithDeferredRequestLog } from "../../src/server/relay";
import { carryProxyError } from "../../src/lib/client-error-body";
import type { RequestLogEntry } from "../../src/server/request-log";

test("the shared cooldown response retains its local code until delivery", async () => {
  const response = cooldownErrorResponse(new CodexMainAccountHardLockError());
  const entries: RequestLogEntry[] = [];
  await responseWithDeferredRequestLog(response, "fixture", Date.now(), { model: "fixture", provider: "fixture" }, entry => entries.push(entry)).text();
  expect(entries[0]?.errorCode).toBe("usage_limit_reached");
});

test.each([200, 400])("an abandoned hard-lock response does not stamp a final %i response", async status => {
  const abandoned = cooldownErrorResponse(new CodexMainAccountHardLockError());
  const final = carryProxyError(abandoned, Response.json({ error: { message: "different outcome" } }, { status }));
  const entries: RequestLogEntry[] = [];
  await responseWithDeferredRequestLog(final, "fixture", Date.now(), { model: "fixture", provider: "fixture" }, entry => entries.push(entry)).text();
  expect(entries).toHaveLength(1);
  expect(entries[0]?.status).toBe(status);
  expect(entries[0]?.errorCode).not.toBe("usage_limit_reached");
});

test("a delivered hard-lock refusal is recorded with its local usage limit code", async () => {
  const refusal = mapCodexAuthContextErrorToResponse(new CodexMainAccountHardLockError(), { now: Date.now() })!;
  const entries: RequestLogEntry[] = [];
  const result = responseWithDeferredRequestLog(refusal, "fixture", Date.now(), { model: "fixture", provider: "fixture" }, entry => entries.push(entry));
  await result.text();
  expect(entries).toHaveLength(1);
  expect(entries[0]?.errorCode).toBe("usage_limit_reached");
});

test.each(["cancel", "read-error"] as const)("a %s is logged as its own outcome", async outcome => {
  const marked = mapCodexAuthContextErrorToResponse(new CodexMainAccountHardLockError(), { now: Date.now() })!;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } }, { highWaterMark: 0 });
  const source = carryProxyError(marked, new Response(body, { status: 429, headers: { "content-type": "application/json" } }));
  const entries: RequestLogEntry[] = [];
  const result = responseWithDeferredRequestLog(source, "fixture", Date.now(), { model: "fixture", provider: "fixture" }, entry => entries.push(entry));
  const reader = result.body!.getReader();
  const pending = reader.read();
  if (outcome === "cancel") { await reader.cancel(); await pending; }
  else { controller.error(new Error("fixture read failure")); await expect(pending).rejects.toThrow("fixture read failure"); }
  expect(entries).toHaveLength(1);
  expect(entries[0]?.status).toBe(outcome === "cancel" ? 499 : 502);
  expect(entries[0]?.errorCode).not.toBe("usage_limit_reached");
});
