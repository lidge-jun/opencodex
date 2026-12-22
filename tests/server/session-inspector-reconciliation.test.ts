import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  attachSessionTurnResponse, captureSessionTurn, finalizeSessionTurn, getCapturedSessionTurn,
  getSessionInspectorMemoryUsageForTests, resetSessionInspectorForTests,
  setSessionInspectorLoadLimitsForTests, setSessionInspectorMemoryLimitsForTests, updateSessionInspectorSettings,
  type CapturedTurn,
} from "../../src/session-inspector";
import * as removal from "../../src/session-inspector/snapshot-removal";
import { parseResponseJsonToBlocks } from "../../src/session-inspector/response-capture";

const previousHome = process.env.OPENCODEX_HOME;
const previousFlag = process.env.OPENCODEX_SESSION_INSPECTOR;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-reconcile-"));
  process.env.OPENCODEX_HOME = home;
  delete process.env.OPENCODEX_SESSION_INSPECTOR;
  resetSessionInspectorForTests();
  updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
});

afterEach(() => {
  resetSessionInspectorForTests();
  setSessionInspectorLoadLimitsForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousFlag === undefined) delete process.env.OPENCODEX_SESSION_INSPECTOR;
  else process.env.OPENCODEX_SESSION_INSPECTOR = previousFlag;
  rmSync(home, { recursive: true });
});

const file = (id: string) => join(home, "session-inspector", "sessions", id + ".json.gz");
const saved = (id: string): { session: { turns: CapturedTurn[] } } =>
  JSON.parse(gunzipSync(readFileSync(file(id))).toString("utf8"));
const capture = (conversationId: string, requestId: string, input = requestId, fallback = false) =>
  captureSessionTurn({
    conversationId, requestId, provider: "provider", model: "model", body: { input },
    payloadSource: fallback ? "inbound-fallback" : "outbound",
  });
const finish = (requestId: string) => finalizeSessionTurn({ requestId, status: 200, durationMs: 12 });
const output = (id: string) => attachSessionTurnResponse(id, parseResponseJsonToBlocks({
  output: [{ type: "message", content: [{ type: "output_text", text: "answer" }] }],
}, "openai-responses"), "response-" + id);
const persist = (persistToDisk: boolean) => updateSessionInspectorSettings({ persistToDisk });
const reduceCount = () => updateSessionInspectorSettings({ maxSessions: 5 });

function populate(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const id = "session-" + i;
    capture(id, id);
    finish(id);
    utimesSync(file(id), 1_600_000_000 + i, 1_600_000_000 + i);
    return file(id);
  });
}

test.skipIf(!removal.supportsSnapshotRemoval())("count trimming continues after a failed removal and retries the same cap", () => {
  const files = populate(7);
  const open = removal.snapshotDirectory;
  let failed = false;
  const probe = spyOn(removal, "snapshotDirectory").mockImplementation(dir => {
    const storage = open(dir);
    if (!storage) return;
    return {
      ...storage,
      clear: run => storage.clear((names, remove) => run(names, name => {
        if (!failed) {
          failed = true;
          throw new Error("busy");
        }
        remove(name);
      })),
    };
  });
  try {
    reduceCount();
    expect(failed).toBe(true);
    expect(files.filter(existsSync)).toHaveLength(6);
  } finally {
    probe.mockRestore();
  }
  reduceCount();
  expect(files.filter(existsSync)).toEqual(files.slice(2));
});

test("an unsupported scoped backend still enforces the cap on loaded sessions", () => {
  const files = populate(6);
  const probe = spyOn(removal, "supportsSnapshotRemoval").mockReturnValue(false);
  try {
    expect(reduceCount().sessionCount).toBe(5);
    expect(files.filter(existsSync)).toHaveLength(5);
  } finally {
    probe.mockRestore();
  }
});

test("two deferred moves preserve sibling completion and release source persistence after both saves", () => {
  capture("A", "sibling");
  capture("A", "first", "initial B", true);
  capture("A", "second", "initial C", true);
  persist(false);
  capture("B", "first");
  capture("C", "second");
  output("sibling");
  finish("sibling");
  persist(true);
  finish("first");
  expect(saved("A").session.turns.map(t => t.id)).toContain("second");
  finish("second");
  expect(saved("A").session.turns.map(t => t.id)).toEqual(["sibling"]);
  expect(saved("A").session.turns[0]).toMatchObject({ status: 200, upstreamResponseId: "response-sibling" });
  capture("A", "later");
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "sibling")?.responseBlocks?.[0]?.text).toBe("answer");
  expect(getCapturedSessionTurn("A", "later")?.id).toBe("later");
  expect(getCapturedSessionTurn("B", "first")?.status).toBe(200);
  expect(getCapturedSessionTurn("C", "second")?.status).toBe(200);
});

test("a retry without completion metadata cannot downgrade a durable sibling during reconciliation", () => {
  capture("A", "retry");
  output("retry");
  capture("A", "moving", "initial", true);
  // The disk writer finished the first attempt while the live view still permits a retry.
  const envelope = saved("A");
  const completed = envelope.session.turns[0]!;
  Object.assign(completed, { inFlight: false, status: 200, durationMs: 12, completedAt: completed.timestamp + 12 });
  writeFileSync(file("A"), gzipSync(JSON.stringify(envelope)));
  persist(false);
  capture("B", "moving");
  capture("A", "retry");
  expect(getCapturedSessionTurn("A", "retry")?.responseBlocks).toBeUndefined();
  persist(true);
  finish("moving");
  capture("A", "after");
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "moving")).toBeNull();
  const retained = getCapturedSessionTurn("A", "retry");
  expect(retained).toMatchObject({ status: 200, upstreamResponseId: "response-retry" });
  expect(retained?.responseBlocks?.[0]?.text).toBe("answer");
});

test("dropping duplicate raw input on load protects the saved original through a later capture", () => {
  capture("A", "full", "input".repeat(2_000));
  finish("full");
  const original = getCapturedSessionTurn("A", "full")!.rawBodyJson;
  expect(original).toBeDefined();
  const limit = getSessionInspectorMemoryUsageForTests().sessionBytes.A! - 4_000;
  resetSessionInspectorForTests();
  setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: limit });
  expect(getCapturedSessionTurn("A", "full")?.id).toBe("full");
  expect(getCapturedSessionTurn("A", "full")?.rawBodyJson).toBeUndefined();
  capture("A", "later");
  expect(getCapturedSessionTurn("A", "later")?.id).toBe("later");
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "full")?.rawBodyJson).toBe(original);
});

test("a deferred move retries the legacy copy after the gzip copy has already been reconciled", () => {
  capture("A", "keep");
  capture("A", "moving", "initial", true);
  const legacy = join(home, "session-inspector", "sessions", "A.json");
  const turns = ["keep", "moving"].map(id => getCapturedSessionTurn("A", id));
  writeFileSync(legacy, JSON.stringify({ ...saved("A").session, turns }) + " ".repeat(128 * 1024));
  persist(false);
  capture("B", "moving");
  persist(true);
  setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 64 * 1024 });
  finish("moving");
  expect(saved("A").session.turns.map(t => t.id)).toEqual(["keep"]);
  expect(JSON.parse(readFileSync(legacy, "utf8")).turns).toHaveLength(2);
  setSessionInspectorLoadLimitsForTests(null);
  output("moving");
  if (existsSync(legacy)) expect(JSON.parse(readFileSync(legacy, "utf8")).turns).toMatchObject([{ id: "keep" }]);
  capture("A", "later");
  expect(saved("A").session.turns.map(t => t.id)).toEqual(["keep", "later"]);
});
