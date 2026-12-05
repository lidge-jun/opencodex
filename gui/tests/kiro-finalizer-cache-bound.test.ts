import { afterEach, expect, test } from "bun:test";
import {
  finalizeKiroDeviceFlow, observeKiroDeviceFinal, subscribeKiroDeviceFinal, type KiroStatusResult,
} from "../src/kiro-device-login-finalizer";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function complete(apiBase: string, flowId: string) {
  observeKiroDeviceFinal(apiBase, flowId, {
    flowId,
    method: "builder-id",
    state: "done",
    expiresAt: Date.now() + 60_000,
    userCode: "ABCD-1234",
    verificationUri: "https://kiro.dev/verify",
  });
}

test("evicts oldest terminal Kiro flows once the cache reaches its 64-entry bound", async () => {
  const apiBase = "http://localhost:9876";
  const fetchedUrls: string[] = [];

  for (let i = 0; i < 80; i++) complete(apiBase, `kiro-bound-flow-${i}`);

  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input));
      return new Response(null, { status: 404 });
    },
  });

  // Oldest evicted flow (index 0) must fall through to fetch and see 404 -> "ended".
  const evictedOutcome = await finalizeKiroDeviceFlow(apiBase, "kiro-bound-flow-0");
  expect(evictedOutcome).toBe("ended");
  expect(fetchedUrls).toHaveLength(1);

  // Recent flow within the 64-entry retention window (index 79) stays cached without fetching.
  const retainedOutcome = await finalizeKiroDeviceFlow(apiBase, "kiro-bound-flow-79");
  expect(retainedOutcome).toBe("added");
  expect(fetchedUrls).toHaveLength(1);
});

test("a terminal result survives cache churn until the active poll settles", async () => {
  const apiBase = "http://localhost:9877";
  const flowId = "kiro-active-during-churn";
  const received: string[] = [];
  const unsubscribe = subscribeKiroDeviceFinal(apiBase, outcome => received.push(outcome));
  const { promise: result, resolve } = Promise.withResolvers<KiroStatusResult>();
  const pending = finalizeKiroDeviceFlow(apiBase, flowId, undefined, { result, cancel() {} });
  try {
    complete(apiBase, flowId);
    for (let i = 0; i < 80; i++) complete("http://localhost:9878", `kiro-other-flow-${i}`);
    expect(finalizeKiroDeviceFlow(apiBase, flowId)).toBe(pending);
    resolve({ kind: "missing" });
    expect(await pending).toBe("added");
    expect(received).toEqual(["added"]);
  } finally {
    unsubscribe();
    resolve({ kind: "missing" });
    await pending;
  }
});
