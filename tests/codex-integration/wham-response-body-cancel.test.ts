import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchCodexUsage, resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let previousHome: string | undefined;

function streamResponse(status: number, text: string, onCancel: () => void): Response {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    cancel() {
      onCancel();
    },
  });
  return new Response(body, { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-wham-body-cancel-"));
  process.env.OPENCODEX_HOME = home;
  resetQuotaQueryBackoffForTests();
});

afterEach(() => {
  resetQuotaQueryBackoffForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

test("cancels unread non-2xx bodies on both paced and unpaced WHAM quota reads", async () => {
  let cancelledCount = 0;

  for (const [index, status] of [503, 429, 401].entries()) {
    const read = await fetchCodexUsage(`paced-acct-${index}`, {}, undefined, {
      now: () => 1_000_000,
      transport: async () => streamResponse(status, `error-${status}`, () => { cancelledCount += 1; }),
    });
    expect(read?.kind).toBe("owner");
    if (read?.kind === "owner") {
      expect(read.response.ok).toBe(false);
      read.settle(false);
    }
  }

  const unpaced = await fetchCodexUsage("unpaced-acct", {}, undefined, {
    unpaced: true,
    transport: async () => streamResponse(500, "unpaced-error", () => { cancelledCount += 1; }),
  });
  expect(unpaced?.kind).toBe("owner");
  if (unpaced?.kind === "owner") {
    unpaced.settle(false);
    // Settling twice must be idempotent and never double-cancel.
    unpaced.settle(false);
  }

  await Promise.resolve();
  expect(cancelledCount).toBe(4);
});

test("does not cancel an already-consumed 200 JSON body on settle(true)", async () => {
  let cancelledCount = 0;
  const read = await fetchCodexUsage<{ plan_type: string }>("ok-acct", {}, undefined, {
    now: () => 2_000_000,
    transport: async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"plan_type":"plus"}'));
          controller.close();
        },
        cancel() {
          cancelledCount += 1;
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  expect(read?.kind).toBe("owner");
  if (read?.kind === "owner") {
    const payload = (await read.response.json()) as { plan_type: string };
    expect(payload.plan_type).toBe("plus");
    read.settle(true, payload);
  }

  await Promise.resolve();
  expect(cancelledCount).toBe(0);
});

test("settlement leaves a response body owned by a reader alone", async () => {
  const response = streamResponse(503, "read by transport", () => {
    throw new Error("the reader owns cancellation");
  });
  const reader = response.body!.getReader();
  try {
    const read = await fetchCodexUsage("locked-acct", {}, undefined, { transport: async () => response });
    expect(read?.kind).toBe("owner");
    if (read?.kind === "owner") read.settle(false);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("read by transport");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
});
