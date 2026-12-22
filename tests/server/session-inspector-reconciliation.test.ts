import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  attachSessionTurnResponse, captureSessionTurn, finalizeSessionTurn, getCapturedSessionTurn,
  deleteCapturedSession, getCapturedSessionDetail,
  clearCapturedSessions, listCapturedSessions,
  getSessionInspectorMemoryUsageForTests, getSessionInspectorSettingsState, resetSessionInspectorForTests,
  setSessionInspectorLoadLimitsForTests, setSessionInspectorMemoryLimitsForTests, updateSessionInspectorSettings,
  type CapturedTurn,
} from "../../src/session-inspector";
import * as removal from "../../src/session-inspector/snapshot-removal";
import * as analyzer from "../../src/session-inspector/analyzer";
import { handleSessionInspectorRoutes } from "../../src/server/management/session-inspector-routes";
import type { ManagementContext } from "../../src/server/management/context";
import { expandedRetainedBytes } from "../../src/session-inspector/retained-size";
import { savedFilesPastLimit } from "../../src/session-inspector/snapshot-reconcile";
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
  const clock = spyOn(Date, "now").mockReturnValue(1_780_000_000_000);
  let files: string[];
  try {
    files = populate(7);
  } finally {
    clock.mockRestore();
  }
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
    expect(files.filter(existsSync)).toEqual([files[0]!, ...files.slice(2)]);
    expect(getCapturedSessionDetail("session-1")).toBeNull();
    expect(getCapturedSessionTurn("session-0", "session-0")?.status).toBe(200);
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

function deleteRequest(id: string) {
  const url = new URL("http://127.0.0.1:10101/api/session-inspector/sessions/" + id);
  return handleSessionInspectorRoutes({
    url, req: new Request(url, { method: "DELETE" }), config: { port: 10101, providers: {} },
  } as ManagementContext);
}

test("storage measurement keeps the remaining files when one metadata read fails", () => {
  const paths = populate(3);
  const original = removal.regularSnapshot;
  const probe = spyOn(removal, "regularSnapshot").mockImplementation(path => {
    if (path === paths[1]) throw new Error("temporarily unavailable");
    return original(path);
  });
  try {
    const state = getSessionInspectorSettingsState();
    expect(state.hasStoredSnapshots).toBe(true);
    expect(state.storageBytes).toBe(readFileSync(paths[0]!).length + readFileSync(paths[2]!).length);
    expect(state.storageMeasurementIncomplete).toBe(true);
    expect(state.savedSessionCount).toBeUndefined();
  } finally { probe.mockRestore(); }
});

test.skipIf(!removal.supportsSnapshotRemoval())("deletion distinguishes an unverified file from an absent ID", async () => {
  capture("saved", "first");
  finish("first");
  const bytes = readFileSync(file("saved"));
  setSessionInspectorMemoryLimitsForTests({ maxTotalBytes: 64 });
  updateSessionInspectorSettings({ enabled: true });
  setSessionInspectorMemoryLimitsForTests(null);
  expect(getCapturedSessionDetail("saved")).toBeNull();
  setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 1 });
  const conflict = await deleteRequest("saved");
  expect(conflict?.status).toBe(409);
  expect(await conflict?.json()).toEqual({ error: "session_delete_incomplete" });
  expect(readFileSync(file("saved"))).toEqual(bytes);
  setSessionInspectorLoadLimitsForTests(null);
  expect((await deleteRequest("saved"))?.status).toBe(200);
  expect((await deleteRequest("saved"))?.status).toBe(404);
});

test("reports saved slots and refused disk-only deletion without a scoped removal backend", async () => {
  const files = populate(6);
  setSessionInspectorMemoryLimitsForTests({ maxTotalBytes: 64 });
  updateSessionInspectorSettings({ enabled: true });
  setSessionInspectorMemoryLimitsForTests(null);
  const removalSupport = spyOn(removal, "supportsSnapshotRemoval").mockReturnValue(false);
  try {
    const state = reduceCount();
    expect(state.sessionCount).toBe(0);
    expect(state.savedSessionCount).toBe(6);
    expect(state.savedSessionLimitExceeded).toBe(true);
    const reply = await deleteRequest("session-0");
    expect(reply?.status).toBe(501);
    expect(await reply?.json()).toEqual({ error: "session_delete_unsupported" });
    expect(files.filter(existsSync)).toEqual(files);
  } finally { removalSupport.mockRestore(); }
});

test.skipIf(!removal.supportsSnapshotRemoval())("finishing an active turn cannot undo the disk count reduction", () => {
  capture("active", "running");
  utimesSync(file("active"), 1_500_000_000, 1_500_000_000);
  const files = [...populate(5), file("active")];
  reduceCount();
  expect(existsSync(file("active"))).toBe(false);
  expect(getCapturedSessionTurn("active", "running")?.inFlight).toBe(true);
  finish("running");
  expect(getCapturedSessionTurn("active", "running")?.status).toBe(200);
  expect(files.filter(existsSync)).toHaveLength(5);
});

test.each(["response-turn", "response-total", "completion-turn"])("saved raw input survives %s pressure", stage => {
  capture("A", "full", "prompt".repeat(2_000));
  const original = saved("A").session.turns[0]!.rawBodyJson;
  expect(original).toBeDefined();
  const usage = getSessionInspectorMemoryUsageForTests();
  setSessionInspectorMemoryLimitsForTests(stage === "response-total"
    ? { maxTotalBytes: usage.totalBytes }
    : { maxTurnBytes: usage.sessionBytes.A! - 4_000 });
  if (stage === "completion-turn") finish("full");
  else output("full");
  const live = getCapturedSessionTurn("A", "full")!;
  expect(live.rawBodyJson).toBeUndefined();
  if (stage === "completion-turn") expect(live.status).toBe(200);
  else expect(live.responseBlocks?.[0]?.text).toBe("answer");
  expect(saved("A").session.turns[0]?.rawBodyJson).toBe(original);
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "full")?.rawBodyJson).toBe(original);
});

test.each([true, false])("delayed response repair sheds duplicate raw input (active child %s)", active => {
  capture("thread", "parent", "start");
  const input = "continue".repeat(1_200);
  captureSessionTurn({
    conversationId: "thread", requestId: "child", provider: "provider", model: "model",
    body: { previous_response_id: "response-parent", input }, payloadSource: "outbound",
  });
  if (!active) finish("child");
  const before = getCapturedSessionTurn("thread", "child")!;
  expect(before.continuation?.incomplete).toBe(true);
  const raw = before.rawBodyJson;
  expect(raw).toBeDefined();
  const maxTurnBytes = expandedRetainedBytes(before) + 80;
  setSessionInspectorMemoryLimitsForTests({ maxTurnBytes });
  output("parent");
  const child = getCapturedSessionTurn("thread", "child");
  expect(child?.blocks.map(b => b.text)).toEqual(["start", "answer", input]);
  expect(child?.inFlight).toBe(active);
  if (!active) expect(child?.status).toBe(200);
  expect(child?.rawBodyJson).toBeUndefined();
  expect(expandedRetainedBytes(child!)).toBeLessThanOrEqual(maxTurnBytes);
  expect(saved("thread").session.turns.find(t => t.id === "child")?.rawBodyJson).toBe(raw);
});

test("reload resolves a move interrupted after destination persistence without hiding siblings", () => {
  capture("A", "stay-A");
  finish("stay-A");
  capture("B", "stay-B");
  finish("stay-B");
  const last = getCapturedSessionTurn("A", "stay-A")!.completedAt!;
  const clock = spyOn(Date, "now").mockReturnValue(last + 5_000);
  try {
    capture("A", "moving", "fallback", true);
  } finally {
    clock.mockRestore();
  }
  const before = readFileSync(file("A"));
  capture("B", "moving", "wire");
  expect(saved("B").session.turns.map(t => t.id)).toContain("moving");
  // Restore the earlier image to model a stop between the two durable writes.
  writeFileSync(file("A"), before);
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "moving")).toBeNull();
  expect(getCapturedSessionTurn("B", "moving")?.blocks[0]?.text).toBe("wire");
  expect(getCapturedSessionTurn("A", "stay-A")?.status).toBe(200);
  expect(getCapturedSessionTurn("B", "stay-B")?.status).toBe(200);
  expect(getCapturedSessionDetail("A")?.summary.lastActivityAt).toBe(last);
  expect(deleteCapturedSession("B")).toBe(true);
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "moving")).toBeNull();
  expect(getCapturedSessionTurn("A", "stay-A")?.status).toBe(200);
});

test("deleting one recovered destination leaves all unrelated saved turns above the live cap", () => {
  const siblings = Array.from({ length: 11 }, (_, i) => "keep-" + i);
  for (const id of siblings) {
    capture("source", id);
    finish(id);
  }
  capture("source", "moving", "initial", true);
  const full = readFileSync(file("source"));
  capture("destination", "moving", "wire");
  updateSessionInspectorSettings({ maxTurnsPerSession: 10 });
  writeFileSync(file("source"), full);
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("source", "moving")).toBeNull();
  expect(deleteCapturedSession("destination")).toBe(true);
  expect(saved("source").session.turns.map(t => t.id)).toEqual(siblings);
});

test.each([true, false])("a return to the source resumes durable writes, siblings %s", siblings => {
  if (siblings) capture("A", "sibling");
  capture("A", "roundtrip", "original", true);
  persist(false);
  capture("B", "roundtrip", "second");
  capture("A", "roundtrip", "back");
  expect(saved("A").session.turns.at(-1)?.payloadSource).toBe("inbound-fallback");
  persist(true);
  finish("roundtrip");
  capture("A", "later");
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "roundtrip")?.blocks[0]?.text).toBe("back");
  expect(getCapturedSessionTurn("A", "later")?.id).toBe("later");
  if (siblings) expect(getCapturedSessionTurn("A", "sibling")?.id).toBe("sibling");
});

test("returning one capture does not release a different pending move", () => {
  capture("A", "first", "old", true);
  capture("A", "second", "saved", true);
  persist(false);
  capture("B", "first");
  capture("C", "second");
  capture("A", "first", "back");
  persist(true);
  finish("first");
  expect(saved("A").session.turns.map(t => t.id)).toContain("second");
  finish("second");
  capture("A", "later");
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "later")?.id).toBe("later");
  expect(getCapturedSessionTurn("A", "first")?.blocks[0]?.text).toBe("back");
  expect(getCapturedSessionTurn("C", "second")?.status).toBe(200);
});

test("a move that would discard saved raw input leaves the source intact", () => {
  const text = "sample".repeat(2_000);
  capture("A", "moving", text, true);
  const raw = saved("A").session.turns[0]?.rawBodyJson;
  expect(raw).toBeDefined();
  setSessionInspectorMemoryLimitsForTests({
    maxTurnBytes: getSessionInspectorMemoryUsageForTests().sessionBytes.A! - 4_000,
  });
  capture("B", "moving", text);
  output("moving");
  finish("moving");
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "moving")?.rawBodyJson).toBe(raw);
  expect(getCapturedSessionTurn("B", "moving")).toBeNull();
});

test("a deferred merge applies the reduced turn limit to both views together", () => {
  for (let i = 0; i < 10; i++) capture("A", "old-" + i);
  capture("A", "moving", "initial", true);
  persist(false);
  capture("B", "moving");
  const recent = Array.from({ length: 10 }, (_, i) => "recent-" + i);
  for (const id of recent) capture("A", id);
  updateSessionInspectorSettings({ maxTurnsPerSession: 10 });
  persist(true);
  finish("moving");
  expect(saved("A").session.turns.map(t => t.id)).toEqual(recent);
});

test.each(["session", "total"] as const)("admit structured input before duplicate raw under %s pressure", scope => {
  const text = "x".repeat(8_000);
  capture("measure", "measure", text);
  const usage = getSessionInspectorMemoryUsageForTests();
  expect(getCapturedSessionTurn("measure", "measure")?.rawBodyJson).toBeDefined();
  clearCapturedSessions();
  setSessionInspectorMemoryLimitsForTests(scope === "session"
    ? { maxSessionBytes: usage.sessionBytes.measure! - 4_000 }
    : { maxTotalBytes: usage.totalBytes - 4_000 });
  capture("fitting", "fitting", text);
  const kept = getCapturedSessionTurn("fitting", "fitting");
  expect(kept?.blocks[0]?.text).toBe(text);
  expect(kept?.rawBodyJson).toBeUndefined();
});

test.skipIf(!removal.supportsSnapshotRemoval())("the destination gets a disk slot before a sibling source gives up its saved turn", () => {
  reduceCount();
  const old = populate(4);
  setSessionInspectorMemoryLimitsForTests({ maxTotalBytes: 64 });
  updateSessionInspectorSettings({ enabled: true });
  setSessionInspectorMemoryLimitsForTests(null);
  capture("A", "sibling");
  capture("A", "moving", "initial", true);
  persist(false);
  capture("B", "moving", "wire");
  persist(true);
  finish("moving");
  expect(saved("A").session.turns.map(t => t.id)).toEqual(["sibling", "moving"]);
  expect(existsSync(file("B"))).toBe(false);
  expect(old.filter(existsSync)).toHaveLength(4);
  expect(getCapturedSessionTurn("B", "moving")?.status).toBe(200);
  updateSessionInspectorSettings({ maxSessions: 6 });
  capture("B", "next");
  expect(saved("B").session.turns.map(t => t.id)).toContain("moving");
  expect(saved("A").session.turns.map(t => t.id)).toEqual(["sibling"]);
});

test("a reduced destination never retires the source's saved raw input", () => {
  updateSessionInspectorSettings({ maxDiskMb: 4 });
  capture("A", "moving", "initial", true);
  const before = readFileSync(file("A"));
  persist(false);
  capture("B", "moving", "wire");
  persist(true);
  const gzip = spyOn(Bun, "gzipSync").mockReturnValueOnce(new Uint8Array(4 * 1024 * 1024 + 1));
  try { finish("moving"); } finally { gzip.mockRestore(); }
  expect(saved("B").session.turns[0]?.rawBodyJson).toBeUndefined();
  expect(readFileSync(file("A"))).toEqual(before);
  capture("B", "next");
  expect(readFileSync(file("A"))).toEqual(before);
});

test("an abandoned move does not block a sibling completion and later source writes", () => {
  updateSessionInspectorSettings({ maxTurnsPerSession: 10 });
  capture("A", "sibling");
  capture("A", "moving", "initial", true);
  const original = saved("A").session.turns[1]!;
  persist(false);
  capture("B", "moving", "wire");
  finish("moving");
  for (let n = 0; n < 10; n++) capture("B", "later-" + n);
  expect(getCapturedSessionTurn("B", "moving")).toBeNull();
  persist(true);
  finish("sibling");
  capture("A", "next");
  const turns = saved("A").session.turns;
  expect(turns.map(t => t.id)).toEqual(["sibling", "moving", "next"]);
  expect(turns[0]?.status).toBe(200);
  expect(turns[1]?.rawBodyJson).toBe(original.rawBodyJson);
  expect(turns[1]?.inFlight).toBe(original.inFlight);
  finish("next");
  for (let i = 0; i < 13; i++) {
    capture("A", "rotate-" + i);
    finish("rotate-" + i);
  }
  const rotated = saved("A").session.turns;
  expect(rotated).toHaveLength(10);
  expect(rotated.find(t => t.id === "moving")?.rawBodyJson).toBe(original.rawBodyJson);
  expect(rotated.map(t => t.id)).not.toContain("sibling");
  expect(rotated.find(t => t.id === "rotate-12")?.status).toBe(200);
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "rotate-12")?.status).toBe(200);
});

test.skipIf(!removal.supportsSnapshotRemoval())("moving a sole turn at the count limit replaces only the source", () => {
  const siblings = populate(4);
  capture("A", "moving", "initial", true);
  reduceCount();
  persist(false);
  capture("B", "moving");
  persist(true);
  finish("moving");
  expect(existsSync(file("A"))).toBe(false);
  expect(existsSync(file("B"))).toBe(true);
  expect(siblings.filter(existsSync)).toEqual(siblings);
});

test.skipIf(!removal.supportsSnapshotRemoval())("deleting an unsaved split child never edits its saved parent", () => {
  capture("earlier", "sibling");
  finish("sibling");
  capture("earlier", "first");
  const original = saved("earlier");
  Reflect.deleteProperty(original.session, "lineageResolved");
  original.session.turns[1]!.requestMetadata._headers = {
    "x-codex-parent-thread-id": "earlier", "thread-id": "child",
  };
  const fileData = gzipSync(JSON.stringify(original));
  writeFileSync(file("earlier"), fileData);
  persist(false);
  resetSessionInspectorForTests();
  const child = listCapturedSessions().find(s => s.isSubagent)!;
  expect(child?.subagentThreadId).toBe("child");
  expect(existsSync(file(child.id))).toBe(false);
  expect(deleteCapturedSession(child.id)).toBe(false);
  expect(getCapturedSessionTurn(child.id, "first")?.id).toBe("first");
  expect(readFileSync(file("earlier"))).toEqual(fileData);
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn(child.id, "first")?.id).toBe("first");
  expect(getCapturedSessionTurn("earlier", "sibling")?.status).toBe(200);
});

test.skipIf(!removal.supportsSnapshotRemoval())("a deferred legacy subagent split retires its saved source", () => {
  capture("earlier", "first");
  const original = saved("earlier");
  Reflect.deleteProperty(original.session, "lineageResolved");
  original.session.turns[0]!.requestMetadata._headers = {
    "x-codex-parent-thread-id": "earlier", "thread-id": "child",
  };
  writeFileSync(file("earlier"), gzipSync(JSON.stringify(original)));
  persist(false);
  resetSessionInspectorForTests();
  const child = listCapturedSessions().find(s => s.isSubagent)!;
  expect(child?.subagentThreadId).toBe("child");
  expect(existsSync(file("earlier"))).toBe(true);
  persist(true);
  captureSessionTurn({
    conversationId: "earlier", requestId: "later", provider: "provider", model: "model",
    headers: { "x-codex-parent-thread-id": "earlier", "thread-id": "child" },
    body: { input: "later" }, payloadSource: "outbound",
  });
  expect(getCapturedSessionTurn(child.id, "later")?.id).toBe("later");
  expect(existsSync(file("earlier"))).toBe(false);
  expect(deleteCapturedSession(child.id)).toBe(true);
  resetSessionInspectorForTests();
  expect(listCapturedSessions()).toHaveLength(0);
});

test("a legacy split sheds duplicate raw input before dropping a child at the turn limit", () => {
  capture("earlier", "first", "content".repeat(1_000));
  finish("first");
  const original = saved("earlier");
  original.session.turns[0]!.requestMetadata._headers = {
    "x-codex-parent-thread-id": "earlier", "thread-id": "child",
  };
  writeFileSync(file("earlier"), gzipSync(JSON.stringify(original)));
  resetSessionInspectorForTests();
  const before = getCapturedSessionTurn("earlier", "first")!;
  expect(before.rawBodyJson).toBeDefined();
  const limit = expandedRetainedBytes(before);
  resetSessionInspectorForTests();
  Reflect.deleteProperty(original.session, "lineageResolved");
  const data = gzipSync(JSON.stringify(original));
  writeFileSync(file("earlier"), data);
  setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: limit });
  const child = listCapturedSessions().find(s => s.isSubagent)!;
  expect(child?.subagentThreadId).toBe("child");
  const turn = getCapturedSessionTurn(child.id, "first")!;
  expect(turn.blocks[0]?.text).toBe(before.blocks[0]?.text);
  expect(turn.rawBodyJson).toBeUndefined();
  expect(expandedRetainedBytes(turn)).toBeLessThanOrEqual(limit);
  expect(readFileSync(file("earlier"))).toEqual(data);

  // A later capture can save the reduced child, including its move receipt.
  const append = (id: string) => captureSessionTurn({
    conversationId: "earlier", requestId: id, provider: "provider", model: "model",
    headers: { "x-codex-parent-thread-id": "earlier", "thread-id": "child" },
    body: { input: id }, payloadSource: "outbound",
  });
  append("next");
  expect(saved(child.id).session.turns.map(t => t.id)).toEqual(["first", "next"]);
  expect(saved(child.id).session.turns[0]?.rawBodyJson).toBeUndefined();
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn(child.id, "first")?.blocks[0]?.text).toBe(before.blocks[0]?.text);
  append("after-restart");
  expect(readFileSync(file("earlier"))).toEqual(data);
  const reduced = readFileSync(file(child.id));
  // Deleting only this child would report success but recreate its turn on restart.
  expect(deleteCapturedSession(child.id)).toBe(false);
  expect(readFileSync(file(child.id))).toEqual(reduced);
  expect(readFileSync(file("earlier"))).toEqual(data);

  // Separately simulate loss of the reduced file. The preserved parent still restores the raw input.
  rmSync(file(child.id));
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn(child.id, "first")?.rawBodyJson).toBe(before.rawBodyJson);
});

function mixedSource(children: string[], enabled: boolean) {
  for (const id of ["parent", ...children]) capture("earlier", id);
  const original = saved("earlier");
  Reflect.deleteProperty(original.session, "lineageResolved");
  for (const t of original.session.turns.slice(1)) t.requestMetadata._headers = {
    "x-codex-parent-thread-id": "earlier", "thread-id": t.id,
  };
  writeFileSync(file("earlier"), gzipSync(JSON.stringify(original)));
  if (!enabled) persist(false);
  resetSessionInspectorForTests();
}

function saveChild(id: string) {
  captureSessionTurn({
    conversationId: "earlier", requestId: id + "-later", provider: "provider", model: "model",
    headers: { "x-codex-parent-thread-id": "earlier", "thread-id": id },
    body: { input: "later" }, payloadSource: "outbound",
  });
}

test("a startup split with one failed child leaves no unowned parent copy", () => {
  mixedSource(["first", "second"], true);
  const originalGzip = Bun.gzipSync;
  const codec = spyOn(Bun, "gzipSync").mockImplementation((data, options) => {
    if (JSON.parse(data.toString()).session?.subagentThreadId === "second") throw new Error("unavailable");
    return originalGzip(data, options);
  });
  let children;
  try { children = listCapturedSessions().filter(s => s.isSubagent); }
  finally { codec.mockRestore(); }
  const first = children.find(c => c.subagentThreadId === "first")!;
  const second = children.find(c => c.subagentThreadId === "second")!;
  expect(existsSync(file(first.id))).toBe(true);
  expect(existsSync(file(second.id))).toBe(false);
  expect(saved("earlier").session.turns.map(t => t.id)).toContain("second");
  saveChild("second");
  expect(saved("earlier").session.turns.map(t => t.id)).toEqual(["parent"]);
  expect(deleteCapturedSession(first.id)).toBe(true);
  resetSessionInspectorForTests();
  expect(getCapturedSessionDetail(first.id)).toBeNull();
  expect(getCapturedSessionTurn(second.id, "second")?.id).toBe("second");
});

test("deleting a saved split child releases its source claim exactly once", () => {
  mixedSource(["first", "second", "third"], false);
  const first = listCapturedSessions().find(c => c.subagentThreadId === "first")!;
  persist(true);
  setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 1 });
  saveChild("first");
  expect(existsSync(file(first.id))).toBe(true);
  expect(saved("earlier").session.turns.map(t => t.id)).toContain("first");
  setSessionInspectorLoadLimitsForTests(null);
  expect(deleteCapturedSession(first.id)).toBe(true);
  expect(saved("earlier").session.turns.map(t => t.id)).toEqual(["parent", "second", "third"]);
  saveChild("second");
  expect(saved("earlier").session.turns.map(t => t.id)).toEqual(["parent", "third"]);
  saveChild("third");
  capture("earlier", "follow-up");
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("earlier", "follow-up")?.id).toBe("follow-up");
  expect(getCapturedSessionDetail(first.id)).toBeNull();
});

test("a mixed legacy source resumes saving after both child moves settle", () => {
  mixedSource(["first", "second"], false);
  expect(listCapturedSessions().filter(s => s.isSubagent)).toHaveLength(2);
  persist(true);
  for (const id of ["first", "second"]) {
    saveChild(id);
    if (id === "first") expect(saved("earlier").session.turns.map(t => t.id)).toContain("second");
  }
  expect(saved("earlier").session.turns.map(t => t.id)).toEqual(["parent"]);
  capture("earlier", "follow-up");
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("earlier", "follow-up")?.id).toBe("follow-up");
});

test("automatic trimming never selects a protected source, even above the limit", () => {
  const names = ["a", "b", "c", "d"];
  const protectedIds = new Set(names.slice(0, 3));
  expect(savedFilesPastLimit(names, 2, protectedIds, id => id, () => 1)).toEqual(["d"]);
});

test.skipIf(!removal.supportsSnapshotRemoval())("automatic trimming spares active and disk-only copies", () => {
  capture("protected", "large", "record".repeat(3_000));
  finish("large");
  capture("running", "live");
  const completed = populate(3);
  utimesSync(file("protected"), 1_400_000_000, 1_400_000_000);
  utimesSync(file("running"), 1_500_000_000, 1_500_000_000);
  reduceCount();
  setSessionInspectorMemoryLimitsForTests({ maxSessionBytes: 16_000 });
  updateSessionInspectorSettings({ enabled: true });
  setSessionInspectorMemoryLimitsForTests(null);
  expect(getCapturedSessionDetail("protected")).toBeNull();
  capture("fresh", "latest");
  expect(existsSync(file("protected"))).toBe(true);
  expect(existsSync(file("running"))).toBe(true);
  expect(existsSync(file("fresh"))).toBe(true);
  expect(completed.filter(existsSync)).toHaveLength(2);
});

for (const kind of ["gzip", "legacy", "paired", "incomplete", "unreadable", "over-budget"]) {
  test.skipIf(!removal.supportsSnapshotRemoval())(`automatic trimming skips unfinished or unverified disk-only records (${kind})`, () => {
    reduceCount();
    const completed = populate(4);
    const older = saved("session-0");
    Object.assign(older.session, { id: "interrupted" });
    const path = file("interrupted");
    const legacy = path.slice(0, -3);
    if (kind === "paired") writeFileSync(path, gzipSync(JSON.stringify(older)));
    if (kind === "incomplete") Reflect.deleteProperty(older.session.turns[0]!, "completedAt");
    if (["gzip", "legacy", "paired"].includes(kind)) older.session.turns[0]!.inFlight = true;
    if (kind === "legacy" || kind === "paired") writeFileSync(legacy, JSON.stringify(older.session));
    else writeFileSync(path, kind === "unreadable" ? "incomplete gzip" : gzipSync(JSON.stringify(older)));
    const files = [path, legacy].filter(existsSync);
    for (const f of files) utimesSync(f, 1_500_000_000, 1_500_000_000);
    const bytes = files.map(f => readFileSync(f));
    if (kind === "over-budget") setSessionInspectorLoadLimitsForTests({ maxTotalDecompressedBytes: 1 });
    capture("fresh", "more");
    expect(files.filter(existsSync)).toEqual(files);
    expect(files.map(f => readFileSync(f))).toEqual(bytes);
    expect(completed.filter(existsSync)).toEqual(kind === "over-budget" ? completed : completed.slice(1));
    expect(existsSync(file("fresh"))).toBe(kind !== "over-budget");
  });
}

test.skipIf(!removal.supportsSnapshotRemoval())("checking a partial move source leaves the victim read budget intact", () => {
  const files = populate(4);
  capture("A", "first", "fallback one", true);
  capture("A", "second", "fallback two", true);
  reduceCount();
  const sourceBytes = gunzipSync(readFileSync(file("A"))).byteLength;
  const victimBytes = gunzipSync(readFileSync(files[0]!)).byteLength;
  persist(false);
  capture("B", "first", "wire one");
  capture("C", "second", "wire two");
  expect(getCapturedSessionDetail("A")).toBeNull();
  persist(true);
  setSessionInspectorLoadLimitsForTests({ maxTotalDecompressedBytes: Math.max(sourceBytes, victimBytes) });
  finish("first");
  expect(existsSync(file("B"))).toBe(true);
  expect(saved("A").session.turns.map(t => t.id)).toEqual(["second"]);
  expect(files.filter(existsSync)).toEqual(files.slice(1));
});

test.skipIf(!removal.supportsSnapshotRemoval())("slot admission and cleanup apply the read budget in the same order", () => {
  reduceCount();
  const completed = populate(4);
  const big = saved("session-0");
  Object.assign(big.session, { id: "z-old" });
  Object.assign(big.session.turns[0]!, { inFlight: true, rawBodyJson: "X".repeat(32_000) });
  writeFileSync(file("z-old"), gzipSync(JSON.stringify(big)));
  utimesSync(file("z-old"), 1_400_000_000, 1_400_000_000);
  const limit = gunzipSync(readFileSync(completed[0]!)).byteLength + 1_024;
  setSessionInspectorLoadLimitsForTests({ maxTotalDecompressedBytes: limit });
  capture("fresh", "more");
  expect(getCapturedSessionTurn("fresh", "more")?.inFlight).toBe(true);
  expect(existsSync(file("fresh"))).toBe(false);
  expect(completed.filter(existsSync)).toEqual(completed);
  expect(existsSync(file("z-old"))).toBe(true);
});

for (const evict of [false, true]) {
  test.skipIf(!removal.supportsSnapshotRemoval())(`an interrupted capture remains protected after hydration (evict live ${evict})`, () => {
    reduceCount();
    capture("interrupted", "missing", "record".repeat(3_000));
    const before = readFileSync(file("interrupted"));
    utimesSync(file("interrupted"), 1_400_000_000, 1_400_000_000);
    const completed = populate(4);
    resetSessionInspectorForTests();
    expect(getCapturedSessionTurn("interrupted", "missing")?.inFlight).toBe(false);
    if (evict) {
      setSessionInspectorMemoryLimitsForTests({ maxSessionBytes: 16_000 });
      updateSessionInspectorSettings({ enabled: true });
      setSessionInspectorMemoryLimitsForTests(null);
    }
    expect(getCapturedSessionTurn("interrupted", "missing") === null).toBe(evict);
    expect(listCapturedSessions()).toHaveLength(evict ? 4 : 5);
    capture("fresh", "more");
    expect(readFileSync(file("interrupted"))).toEqual(before);
    expect(completed.filter(existsSync)).toHaveLength(3);
    expect(existsSync(file("fresh"))).toBe(true);
  });
}

test.skipIf(!removal.supportsSnapshotRemoval())("a loaded move receipt protects the completed source outside the load window", () => {
  reduceCount();
  capture("before", "moving", "fallback", true);
  const old = saved("before");
  capture("after", "moving", "wire");
  finish("moving");
  const completed = populate(3);
  expect(getCapturedSessionDetail("before")).toBeNull();
  const first = old.session.turns[0]!;
  Object.assign(first, { inFlight: false, completedAt: first.timestamp + 20, status: 200 });
  const image = gzipSync(JSON.stringify(old));
  writeFileSync(file("before"), image);
  utimesSync(file("before"), 1_500_000_000, 1_500_000_000);
  capture("fresh", "more");
  expect(readFileSync(file("before"))).toEqual(image);
  expect(completed.filter(existsSync)).toEqual(completed.slice(1));
});

test.skipIf(!removal.supportsSnapshotRemoval())("disk-only interrupted slots can keep a new capture memory-only", () => {
  reduceCount();
  capture("active", "running");
  const interrupted = saved("active");
  for (let i = 0; i < 5; i++) {
    const id = "interrupted-" + i;
    Object.assign(interrupted.session, { id });
    writeFileSync(file(id), gzipSync(JSON.stringify(interrupted)));
    utimesSync(file(id), 1_500_000_000 + i, 1_500_000_000 + i);
  }
  expect(deleteCapturedSession("active")).toBe(true);
  capture("fresh", "more");
  expect(getCapturedSessionTurn("fresh", "more")?.inFlight).toBe(true);
  expect(existsSync(file("fresh"))).toBe(false);
  for (let i = 0; i < 5; i++) expect(existsSync(file("interrupted-" + i))).toBe(true);
  // An explicit settings change remains an independent request to trim in disk order.
  Object.assign(interrupted.session, { id: "extra" });
  writeFileSync(file("extra"), gzipSync(JSON.stringify(interrupted)));
  reduceCount();
  expect(existsSync(file("interrupted-0"))).toBe(false);
});

test.skipIf(!removal.supportsSnapshotRemoval())("tied activity times do not let a new file exceed the disk count", () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_780_000_000_000);
  try {
    const paths = populate(6);
    reduceCount();
    expect(getCapturedSessionDetail("session-0")).toBeNull();
    expect(paths.filter(existsSync)).toEqual(paths.slice(1));
    const total = getSessionInspectorMemoryUsageForTests().totalBytes;
    setSessionInspectorMemoryLimitsForTests({ maxTotalBytes: total - 1 });
    updateSessionInspectorSettings({ enabled: true });
    setSessionInspectorMemoryLimitsForTests(null);
    capture("fresh", "more");
    expect(existsSync(file("fresh"))).toBe(true);
    expect(paths.filter(existsSync)).toHaveLength(4);
  } finally {
    clock.mockRestore();
  }
});

for (const timing of ["increasing", "tied"]) {
  test.skipIf(!removal.supportsSnapshotRemoval())(`full protected slots keep a fresh capture in memory (${timing} activity)`, () => {
    let now = 1_780_000_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => timing === "increasing" ? ++now : now);
    try {
      const paths = populate(6);
      // Make disk order independent of both insertion order and the session ID.
      if (timing === "tied") utimesSync(file("session-3"), 1_500_000_000, 1_500_000_000);
      reduceCount();
      const kept = paths.filter((_, i) => i !== (timing === "tied" ? 3 : 0));
      expect(paths.filter(existsSync)).toEqual(kept);
      expect(listCapturedSessions().map(session => file(session.id)).sort()).toEqual(kept);
      const originals = kept.map(path => readFileSync(path));
      setSessionInspectorMemoryLimitsForTests({ maxTotalBytes: 64 });
      updateSessionInspectorSettings({ enabled: true });
      setSessionInspectorMemoryLimitsForTests(null);
      expect(listCapturedSessions()).toHaveLength(0);
      capture("fresh", "more");
      expect(getCapturedSessionTurn("fresh", "more")?.id).toBe("more");
      expect(existsSync(file("fresh"))).toBe(false);
      expect(kept.map(path => readFileSync(path))).toEqual(originals);
    } finally {
      clock.mockRestore();
    }
  });
}

test("a second deferred move retires the intermediate copy despite unresolved first-source cleanup", () => {
  capture("A", "stay-A");
  capture("B", "stay-B");
  capture("A", "moving", "fallback", true);
  persist(false);
  capture("B", "moving", "intermediate");
  persist(true);
  setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 1 });
  output("moving");
  for (const id of ["A", "B"]) expect(saved(id).session.turns.map(t => t.id)).toContain("moving");
  persist(false);
  capture("C", "moving", "final");
  setSessionInspectorLoadLimitsForTests(null);
  persist(true);
  finish("moving");
  expect(saved("C").session.turns[0]?.status).toBe(200);
  expect(saved("B").session.turns.map(t => t.id)).toEqual(["stay-B"]);
  capture("B", "later");
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "moving")).toBeNull();
  expect(getCapturedSessionTurn("A", "stay-A")?.id).toBe("stay-A");
  expect(getCapturedSessionTurn("B", "moving")).toBeNull();
  expect(getCapturedSessionTurn("B", "stay-B")?.id).toBe("stay-B");
  expect(getCapturedSessionTurn("B", "later")?.id).toBe("later");
  expect(getCapturedSessionTurn("C", "moving")?.blocks[0]?.text).toBe("final");
});

test.each([false, true])("a full window of abandoned moves rotates when needed (first save on completion %s)", late => {
  updateSessionInspectorSettings({ maxTurnsPerSession: 10 });
  const ids = Array.from({ length: 10 }, (_, i) => "old-" + i);
  for (const id of ids) capture("A", id, "fallback", true);
  const before = readFileSync(file("A"));
  persist(false);
  for (const id of ids) capture("B", id, "wire");
  for (const id of ids) capture("B", "next-" + id);
  expect(getCapturedSessionTurn("B", ids[9]!)).toBeNull();
  expect(readFileSync(file("A"))).toEqual(before);
  if (!late) persist(true);
  capture("A", "later");
  if (late) persist(true);
  finish("later");
  const turns = saved("A").session.turns;
  expect(turns.map(t => t.id)).toEqual([...ids.slice(1), "later"]);
  expect(turns[9]?.status).toBe(200);
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "later")?.status).toBe(200);
});

test("source rotation releases old claims across repeated full windows without sacrificing live moves", () => {
  updateSessionInspectorSettings({ maxTurnsPerSession: 10 });
  for (const batch of ["first", "second"]) {
    const ids = Array.from({ length: 10 }, (_, i) => batch + "-" + i);
    for (const id of ids) capture("A", id, "fallback", true);
    expect(saved("A").session.turns.map(t => t.id)).toEqual(ids);
    persist(false);
    for (const id of ids) capture(batch, id, "wire");
    persist(true);
    capture("A", "waiting-" + batch);
    expect(saved("A").session.turns.map(t => t.id)).toEqual(ids);
    expect(saved("A").session.turns[0]?.inFlight).toBe(true);
    finish("waiting-" + batch);
    expect(saved("A").session.turns.map(t => t.id)).toEqual(ids);
    persist(false);
    for (const id of ids) capture(batch, "drop-" + id);
    persist(true);
  }
  capture("A", "latest");
  finish("latest");
  expect(saved("A").session.turns.find(t => t.id === "latest")?.status).toBe(200);
});

test("a partially sufficient rotation makes room before new additions are deferred", () => {
  updateSessionInspectorSettings({ maxTurnsPerSession: 10 });
  for (let i = 0; i < 7; i++) {
    capture("A", "old-" + i);
    finish("old-" + i);
  }
  for (const id of ["B", "C", "D"]) capture("A", id, "fallback", true);
  persist(false);
  for (const id of ["B", "C", "D"]) capture(id, id, "wire");
  for (let i = 0; i < 6; i++) capture("A", "new-" + i);
  persist(true);
  finish("B");
  const ids = saved("A").session.turns.map(t => t.id);
  expect(ids).toHaveLength(10);
  expect(ids).toContain("C");
  expect(ids).toContain("D");
  for (let i = 3; i < 7; i++) expect(ids).not.toContain("old-" + i);
  expect(ids).toContain("new-4");
  expect(ids).not.toContain("new-5");
});

for (const order of [["first", "second"], ["second", "first"]] as const) {
  test(`retiring ${order[0]} at the turn limit preserves the other unsaved move`, () => {
    updateSessionInspectorSettings({ maxTurnsPerSession: 10 });
    capture("A", "first", "fallback one", true);
    capture("A", "second", "fallback two", true);
    const old = saved("A").session.turns.find(t => t.id === order[1])!;
    persist(false);
    capture("B", "first");
    capture("C", "second");
    persist(true);
    const live = Array.from({ length: 10 }, (_, i) => "new-" + i);
    for (const id of live) capture("A", id);
    finish(order[0]);
    const interim = saved("A").session.turns;
    expect(interim).toHaveLength(10);
    expect(interim.find(t => t.id === order[1])?.rawBodyJson).toBe(old.rawBodyJson);
    expect(interim.map(t => t.id)).not.toContain(order[0]);
    expect(existsSync(file(order[1] === "first" ? "B" : "C"))).toBe(false);
    finish(order[1]);
    expect(saved("A").session.turns.map(t => t.id)).toEqual(live);
    resetSessionInspectorForTests();
    expect(getCapturedSessionTurn("B", "first")?.status).toBe(200);
    expect(getCapturedSessionTurn("C", "second")?.status).toBe(200);
  });
}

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

test("a return cannot overwrite a sibling completed only in the saved source", () => {
  capture("A", "sibling");
  capture("A", "moving", "fallback", true);
  const envelope = saved("A");
  const first = envelope.session.turns[0]!;
  Object.assign(first, { status: 200, inFlight: false, completedAt: first.timestamp + 10 });
  writeFileSync(file("A"), gzipSync(JSON.stringify(envelope)));
  persist(false);
  capture("B", "moving", "second");
  capture("A", "moving", "back");
  persist(true);
  finish("moving");
  capture("A", "later");
  expect(saved("A").session.turns[0]?.status).toBe(200);
});

for (const limit of ["count", "turns"]) {
  test.skipIf(!removal.supportsSnapshotRemoval())(`explicit ${limit} trimming does not transfer a retired receipt to a reused ID`, () => {
    capture("A", "moving", "fallback", true);
    const envelope = saved("A");
    Reflect.deleteProperty(envelope.session.turns[0]!, "rawBodyJson");
    const original = gzipSync(JSON.stringify(envelope));
    capture("B", "moving", "body".repeat(6_000));
    finish("moving");
    if (limit === "turns") {
      for (let i = 0; i < 10; i++) capture("B", "later-" + i);
    } else {
      populate(5);
      utimesSync(file("B"), 1_400_000_000, 1_400_000_000);
    }
    writeFileSync(file("A"), original);
    resetSessionInspectorForTests();
    expect(getCapturedSessionTurn("A", "moving")).toBeNull();
    expect(getCapturedSessionTurn("B", "moving")?.status).toBe(200);
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: 12_000 });
    updateSessionInspectorSettings({ enabled: true });
    setSessionInspectorMemoryLimitsForTests(null);
    if (limit === "turns") {
      updateSessionInspectorSettings({ maxTurnsPerSession: 10 });
      expect(saved("B").session.turns.map(t => t.id)).not.toContain("moving");
    } else {
      reduceCount();
      expect(existsSync(file("B"))).toBe(false);
      updateSessionInspectorSettings({ maxSessions: 10 });
      capture("B", "independent");
    }
    expect(deleteCapturedSession("B")).toBe(true);
    expect(existsSync(file("B"))).toBe(false);
    expect(readFileSync(file("A"))).toEqual(original);
  });
}

for (const keepSibling of [false, true]) {
  test.skipIf(!removal.supportsSnapshotRemoval())(`recovered deletion survives memory eviction (live sibling ${keepSibling})`, () => {
    capture("A", "moving", "fallback", true);
    const original = readFileSync(file("A"));
    capture("B", "moving", "body".repeat(6_000));
    finish("moving");
    if (keepSibling) {
      capture("B", "other");
      finish("other");
    }
    writeFileSync(file("A"), original);
    resetSessionInspectorForTests();
    expect(getCapturedSessionTurn("A", "moving")).toBeNull();
    expect(getCapturedSessionTurn("B", "moving")?.status).toBe(200);
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: 12_000 });
    updateSessionInspectorSettings({ enabled: true });
    setSessionInspectorMemoryLimitsForTests(null);
    expect(getCapturedSessionTurn("B", "moving")).toBeNull();
    expect(!!getCapturedSessionDetail("B")).toBe(keepSibling);
    expect(existsSync(file("B"))).toBe(true);
    setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 1 });
    expect(deleteCapturedSession("B")).toBe(false);
    expect(existsSync(file("B"))).toBe(true);
    setSessionInspectorLoadLimitsForTests(null);
    expect(deleteCapturedSession("B")).toBe(true);
    expect(existsSync(file("A"))).toBe(false);
    resetSessionInspectorForTests();
    expect(listCapturedSessions()).toEqual([]);
  });
}

test.skipIf(!removal.supportsSnapshotRemoval())("deleting a recovered destination retries an unreadable sole source", () => {
  capture("A", "moving", "fallback", true);
  const original = readFileSync(file("A"));
  capture("B", "moving", "wire");
  writeFileSync(file("A"), original);
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "moving")).toBeNull();
  setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 1 });
  expect(deleteCapturedSession("B")).toBe(false);
  expect(existsSync(file("B"))).toBe(true);
  setSessionInspectorLoadLimitsForTests(null);
  expect(deleteCapturedSession("B")).toBe(true);
  expect(existsSync(file("A"))).toBe(false);
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "moving")).toBeNull();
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

test("an unsupported count reduction keeps a protected loaded session and the original settings", async () => {
  let now = 1_780_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => ++now);
  try { populate(6); } finally { clock.mockRestore(); }
  const envelope = saved("session-0");
  envelope.session.turns[0]!.rawBodyJson = JSON.stringify({ input: "body".repeat(6_000) });
  const bytes = gzipSync(JSON.stringify(envelope));
  writeFileSync(file("session-0"), bytes);
  resetSessionInspectorForTests();
  setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: 10_000 });
  expect(getCapturedSessionTurn("session-0", "session-0")?.rawBodyJson).toBeUndefined();
  const before = getSessionInspectorSettingsState();
  expect(before.sessionCount).toBe(6);
  const probe = spyOn(removal, "supportsSnapshotRemoval").mockReturnValue(false);
  try {
    const url = new URL("http://127.0.0.1:10101/api/session-inspector/settings");
    const req = new Request(url, { method: "PUT", body: JSON.stringify({ maxSessions: 5, persistToDisk: false }) });
    const response = await handleSessionInspectorRoutes({ url, req, config: { port: 10101, providers: {} } } as ManagementContext);
    expect(response?.status).toBe(501);
    expect(await response?.json()).toEqual({ error: "session_count_trim_unsupported" });
    expect(getSessionInspectorSettingsState().settings).toEqual(before.settings);
    expect(getCapturedSessionTurn("session-0", "session-0")?.id).toBe("session-0");
    expect(readFileSync(file("session-0"))).toEqual(bytes);
    resetSessionInspectorForTests();
    expect(getSessionInspectorSettingsState().settings).toEqual(before.settings);
  } finally { probe.mockRestore(); }
});

test("final tree repair cannot admit an oversized turn after three eviction passes", () => {
  persist(false);
  for (const id of ["first", "second", "third", "last"]) {
    capture("tree", id, id === "first" ? "large".repeat(3_000) : id);
    finish(id);
  }
  // Bound the test to one oversized root per pass. The last repair grows a survivor.
  const place = analyzer.placeTurnInTree;
  const repaired: string[] = [];
  const probe = spyOn(analyzer, "placeTurnInTree").mockImplementation((prior, turn) => {
    const result = place(prior, turn);
    if (!prior.length && "id" in turn) {
      repaired.push(String(turn.id));
      result.tree.branchId = "root".repeat(4_000);
    } else result.tree.branchId = "main"; // Do not propagate the synthetic growth to descendants.
    return result;
  });
  try {
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: 10_000 });
    capture("new", "candidate");
    expect(repaired).toEqual(["second", "third", "last"]);
    expect(getCapturedSessionTurn("new", "candidate")).toBeNull();
    expect(getCapturedSessionTurn("tree", "first")?.id).toBe("first");
    expect(getCapturedSessionTurn("tree", "last")?.tree.branchId.length).toBeLessThan(10_000);
  } finally { probe.mockRestore(); }
});

for (const persistToDisk of [false, true]) {
  test.skipIf(!removal.supportsSnapshotRemoval())(`a recovered move survives a live turn trim (persistence ${persistToDisk})`, () => {
    capture("A", "moving", "original", true);
    const parent = saved("A");
    Reflect.deleteProperty(parent.session.turns[0]!, "rawBodyJson");
    capture("B", "moving");
    finish("moving");
    for (let i = 0; i < 10; i++) capture("B", "later-" + i);
    writeFileSync(file("A"), gzipSync(JSON.stringify(parent)));
    resetSessionInspectorForTests();
    expect(getCapturedSessionTurn("A", "moving")).toBeNull();
    expect(getCapturedSessionTurn("B", "moving")?.id).toBe("moving");
    updateSessionInspectorSettings({ maxTurnsPerSession: 10, persistToDisk });
    expect(getCapturedSessionTurn("B", "moving")).toBeNull();
    expect(saved("B").session.turns.some(t => t.id === "moving")).toBe(!persistToDisk);
    expect(deleteCapturedSession("B")).toBe(true);
    expect(existsSync(file("B"))).toBe(false);
    // An explicit durable trim already expired the destination's receipt.
    expect(existsSync(file("A"))).toBe(persistToDisk);
    if (!persistToDisk) {
      resetSessionInspectorForTests();
      expect(listCapturedSessions()).toHaveLength(0);
    }
  });
}

test.skipIf(!removal.supportsSnapshotRemoval())("a saved deferred move requires successful source cleanup before deletion", async () => {
  capture("A", "moving", "fallback", true);
  persist(false);
  capture("B", "moving");
  persist(true);
  const unsupported = spyOn(removal, "supportsSnapshotRemoval").mockReturnValue(false);
  try {
    finish("moving");
    expect(existsSync(file("A"))).toBe(true);
    expect(saved("B").session.turns[0]?.status).toBe(200);
    expect((await deleteRequest("B"))?.status).toBe(501);
    expect(existsSync(file("B"))).toBe(true);
  } finally { unsupported.mockRestore(); }
  expect(deleteCapturedSession("B")).toBe(true);
  resetSessionInspectorForTests();
  expect(listCapturedSessions()).toHaveLength(0);
});

test("a recovered move rechecks response coverage before deleting the source", () => {
  capture("A", "moving", "fallback", true);
  const original = saved("A");
  capture("B", "moving");
  writeFileSync(file("A"), gzipSync(JSON.stringify(original)));
  resetSessionInspectorForTests();
  expect(getCapturedSessionTurn("A", "moving")).toBeNull();
  original.session.turns[0]!.upstreamResponseId = "new-answer";
  const enriched = gzipSync(JSON.stringify(original));
  writeFileSync(file("A"), enriched);
  expect(deleteCapturedSession("B")).toBe(false);
  expect(readFileSync(file("A"))).toEqual(enriched);
  expect(existsSync(file("B"))).toBe(true);
});

test("a startup split keeps an independently reduced parent intact across a child retry", () => {
  mixedSource(["first", "second"], true);
  const source = saved("earlier");
  const raw = JSON.stringify({ input: "retained".repeat(3_000) });
  source.session.turns[0]!.rawBodyJson = raw;
  writeFileSync(file("earlier"), gzipSync(JSON.stringify(source)));
  setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: 10_000 });
  const originalGzip = Bun.gzipSync;
  const codec = spyOn(Bun, "gzipSync").mockImplementation((data, options) => {
    if (JSON.parse(data.toString()).session?.subagentThreadId === "second") throw new Error("unavailable");
    return originalGzip(data, options);
  });
  let children;
  try { children = listCapturedSessions().filter(s => s.isSubagent); }
  finally { codec.mockRestore(); }
  const first = children.find(c => c.subagentThreadId === "first")!;
  expect(getCapturedSessionTurn("earlier", "parent")?.rawBodyJson).toBeUndefined();
  expect(existsSync(file(first.id))).toBe(true);
  expect(saved("earlier").session.turns.map(t => t.id)).toEqual(["parent", "second"]);
  saveChild("second");
  expect(saved("earlier").session.turns.map(t => t.id)).toEqual(["parent"]);
  expect(saved("earlier").session.turns[0]!.rawBodyJson).toBe(raw);
  expect(deleteCapturedSession(first.id)).toBe(true);
  resetSessionInspectorForTests();
  expect(getCapturedSessionDetail(first.id)).toBeNull();
  expect(getCapturedSessionTurn("earlier", "parent")?.rawBodyJson).toBe(raw);
});

for (const recovered of [true, false]) {
  for (const keepLegacy of [true, false]) {
    test.skipIf(!removal.supportsSnapshotRemoval())(`paired cleanup after a failed legacy unlink (recovered ${recovered}, legacy ${keepLegacy})`, () => {
      capture("A", "moving", "fallback", true);
      const parent = saved("A");
      Reflect.deleteProperty(parent.session.turns[0]!, "rawBodyJson");
      const original = gzipSync(JSON.stringify(parent));
      if (!recovered) persist(false);
      capture("B", "moving", "replacement");
      if (!recovered) {
        persist(true);
        setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 1 });
      }
      finish("moving");
      for (let i = 0; i < 10; i++) capture("B", "later-" + i);
      writeFileSync(file("A"), original);
      if (recovered) resetSessionInspectorForTests();
      expect(getCapturedSessionTurn("A", "moving")).toBeNull();
      const moved = getCapturedSessionTurn("B", "moving")!;
      expect(moved.status).toBe(200);
      const legacy = join(home, "session-inspector", "sessions", "B.json");
      // A directory at the old file name makes the first unlink fail on Windows and POSIX.
      mkdirSync(legacy);
      updateSessionInspectorSettings({ maxTurnsPerSession: 10 });
      setSessionInspectorLoadLimitsForTests(null);
      expect(saved("B").session.turns.map(t => t.id)).not.toContain("moving");
      rmdirSync(legacy);
      const survivor = getCapturedSessionTurn("B", "later-0");
      writeFileSync(legacy, JSON.stringify({ ...saved("B").session, turns: keepLegacy ? [moved] : [survivor] }));
      if (keepLegacy) {
        parent.session.turns[0]!.upstreamResponseId = "uncovered";
        const changed = gzipSync(JSON.stringify(parent));
        writeFileSync(file("A"), changed);
        expect(deleteCapturedSession("B")).toBe(false);
        expect(readFileSync(file("A"))).toEqual(changed);
        expect(existsSync(legacy)).toBe(true);
        writeFileSync(file("A"), original);
      }
      expect(deleteCapturedSession("B")).toBe(true);
      expect(existsSync(file("B")) || existsSync(legacy)).toBe(false);
      expect(existsSync(file("A"))).toBe(!keepLegacy);
      if (!keepLegacy) expect(readFileSync(file("A"))).toEqual(original);
    });
  }
}

for (const encoding of ["gzip", "legacy"]) {
  test(`a loaded destination checks the source rejected by expanded memory admission (${encoding})`, () => {
    capture("A", "sibling", "intact".repeat(5_000));
    finish("sibling");
    capture("A", "moving", "fallback", true);
    const source = { ...saved("A").session, turns: ["sibling", "moving"].map(id => getCapturedSessionTurn("A", id)!) };
    const original = readFileSync(file("A"));
    capture("B", "moving", "replacement");
    finish("moving");
    const path = encoding === "gzip" ? file("A") : join(home, "session-inspector", "sessions", "A.json");
    if (encoding === "legacy") rmSync(file("A"));
    writeFileSync(path, encoding === "gzip" ? original : JSON.stringify(source));
    resetSessionInspectorForTests();
    setSessionInspectorMemoryLimitsForTests({ maxSessionBytes: 12_000 });
    expect(getCapturedSessionDetail("A")).toBeNull();
    expect(getCapturedSessionTurn("B", "moving")?.status).toBe(200);
    setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 1 });
    expect(deleteCapturedSession("B")).toBe(false);
    expect(existsSync(file("B"))).toBe(true);
    setSessionInspectorLoadLimitsForTests(null);
    expect(deleteCapturedSession("B")).toBe(true);
    resetSessionInspectorForTests();
    expect(getCapturedSessionTurn("A", "moving")).toBeNull();
    expect(getCapturedSessionTurn("A", "sibling")?.blocks[0]?.text).toBe("intact".repeat(5_000));
  });
}

for (const legacy of [false, true]) {
  for (const rejectSource of [false, true]) {
    test.skipIf(!removal.supportsSnapshotRemoval())(`disk-only destination refuses unresolved move (legacy ${legacy}, source rejected ${rejectSource})`, async () => {
      capture("source", "sibling", rejectSource ? "keep".repeat(6_000) : "keep");
      finish("sibling");
      capture("source", "moved", "fallback", true);
      const original = readFileSync(file("source"));
      capture("destination", "moved", "replacement");
      finish("moved");
      capture("destination", "other", "large".repeat(6_000));
      finish("other");
      writeFileSync(file("source"), original);
      const path = legacy ? join(home, "session-inspector", "sessions", "destination.json") : file("destination");
      if (legacy) {
        const turns = ["moved", "other"].map(id => getCapturedSessionTurn("destination", id));
        writeFileSync(path, JSON.stringify({ ...saved("destination").session, turns }));
        rmSync(file("destination"));
      }
      const bytes = readFileSync(path);
      resetSessionInspectorForTests();
      setSessionInspectorMemoryLimitsForTests({ maxSessionBytes: 12_000 });
      expect(getCapturedSessionDetail("destination")).toBeNull();
      expect(!!getCapturedSessionDetail("source")).toBe(!rejectSource);
      const reply = await deleteRequest("destination");
      expect(reply?.status).toBe(409);
      expect(await reply?.json()).toEqual({ error: "session_delete_incomplete" });
      expect(readFileSync(file("source"))).toEqual(original);
      expect(readFileSync(path)).toEqual(bytes);

      // Once the two copies load, exact reconciliation may retire only the verified predecessor.
      resetSessionInspectorForTests();
      expect(getCapturedSessionTurn("destination", "moved")?.status).toBe(200);
      expect(getCapturedSessionTurn("source", "moved")).toBeNull();
      expect(deleteCapturedSession("destination")).toBe(true);
      resetSessionInspectorForTests();
      expect(getCapturedSessionTurn("source", "moved")).toBeNull();
      expect(getCapturedSessionTurn("source", "sibling")?.status).toBe(200);
    });
  }
}

test.skipIf(!removal.supportsSnapshotRemoval())("a new live turn cannot mask a disk-only destination during deletion", async () => {
  capture("source", "moved", "fallback", true);
  const original = readFileSync(file("source"));
  capture("destination", "moved", "replacement");
  finish("moved");
  capture("destination", "other", "large".repeat(6_000));
  finish("other");
  const stored = readFileSync(file("destination"));
  writeFileSync(file("source"), original);
  resetSessionInspectorForTests();
  setSessionInspectorMemoryLimitsForTests({ maxSessionBytes: 12_000 });
  expect(getCapturedSessionDetail("destination")).toBeNull();
  capture("destination", "fresh");
  expect(getCapturedSessionTurn("destination", "fresh")?.id).toBe("fresh");
  expect((await deleteRequest("destination"))?.status).toBe(409);
  expect(readFileSync(file("destination"))).toEqual(stored);
  expect(readFileSync(file("source"))).toEqual(original);
  expect(getCapturedSessionTurn("destination", "fresh")?.id).toBe("fresh");
  expect(deleteCapturedSession("source")).toBe(true);
  expect(deleteCapturedSession("destination")).toBe(true);
  expect(getCapturedSessionDetail("destination")).toBeNull();
});

test.skipIf(!removal.supportsSnapshotRemoval())("disk-only destination with a settled move can retry a bounded check", async () => {
  capture("source", "moved", "fallback", true);
  capture("destination", "moved", "replacement");
  finish("moved");
  expect(existsSync(file("source"))).toBe(false);
  capture("unrelated", "unrelated");
  const other = readFileSync(file("unrelated"));
  const bytes = readFileSync(file("destination"));
  resetSessionInspectorForTests();
  setSessionInspectorMemoryLimitsForTests({ maxSessionBytes: 128 });
  expect(listCapturedSessions()).toHaveLength(0);
  setSessionInspectorLoadLimitsForTests({ maxTotalDecompressedBytes: gunzipSync(bytes).length });
  expect((await deleteRequest("destination"))?.status).toBe(409);
  expect(readFileSync(file("destination"))).toEqual(bytes);
  setSessionInspectorLoadLimitsForTests(null);
  expect((await deleteRequest("destination"))?.status).toBe(200);
  expect(existsSync(file("destination"))).toBe(false);
  expect(readFileSync(file("unrelated"))).toEqual(other);
});

for (const cutoff of ["count", "read", "live trim"]) {
  test.skipIf(!removal.supportsSnapshotRemoval())(`a loaded destination checks predecessors beyond the startup window (${cutoff})`, async () => {
    const unrelated = populate(4);
    capture("source", "moving", "original", true);
    if (cutoff !== "read") reduceCount();
    const original = saved("source");
    if (cutoff === "live trim") Reflect.deleteProperty(original.session.turns[0]!, "rawBodyJson");
    const before = gzipSync(JSON.stringify(original));
    capture("destination", "moving", "replacement");
    finish("moving");
    if (cutoff === "live trim") {
      for (let i = 0; i < 10; i++) capture("destination", "later-" + i);
    }
    const stored = readFileSync(file("destination"));
    writeFileSync(file("source"), before);
    utimesSync(file("source"), 1_400_000_000, 1_400_000_000);
    resetSessionInspectorForTests();
    if (cutoff === "read") setSessionInspectorLoadLimitsForTests({ maxTotalDecompressedBytes: gunzipSync(stored).length });
    expect(getCapturedSessionTurn("destination", "moving")?.status).toBe(200);
    expect(getCapturedSessionDetail("source")).toBeNull();
    setSessionInspectorLoadLimitsForTests(null);
    if (cutoff === "live trim") {
      updateSessionInspectorSettings({ maxTurnsPerSession: 10, persistToDisk: false });
      expect(getCapturedSessionTurn("destination", "moving")).toBeNull();
    }
    const reply = await deleteRequest("destination");
    expect(reply?.status).toBe(409);
    expect(await reply?.json()).toEqual({ error: "session_delete_incomplete" });
    expect(readFileSync(file("source"))).toEqual(before);
    expect(readFileSync(file("destination"))).toEqual(stored);
    expect(getCapturedSessionDetail("destination")).not.toBeNull();
    expect(unrelated.filter(existsSync)).toEqual(unrelated);
    if (cutoff === "count") {
      const probe = spyOn(removal, "supportsSnapshotRemoval").mockReturnValue(false);
      try {
        expect((await deleteRequest("destination"))?.status).toBe(501);
        expect(readFileSync(file("destination"))).toEqual(stored);
        expect(readFileSync(file("source"))).toEqual(before);
        expect(deleteCapturedSession("session-0")).toBe(true);
      } finally { probe.mockRestore(); }
      expect(existsSync(unrelated.shift()!)).toBe(false);
    }
    updateSessionInspectorSettings({ maxSessions: 10, maxTurnsPerSession: 20, persistToDisk: true });
    resetSessionInspectorForTests();
    expect(deleteCapturedSession("destination")).toBe(true);
    resetSessionInspectorForTests();
    expect(getCapturedSessionTurn("source", "moving")).toBeNull();
    expect(unrelated.filter(existsSync)).toEqual(unrelated);
  });
}

test("disabling capture clears every active turn even after the pending index rotates", () => {
  capture("protected", "keep");
  finish("keep");
  const parent = saved("protected");
  const stamp = parent.session.turns[0]!.timestamp;
  parent.session.turns[0]!.rawBodyJson = JSON.stringify({ input: "body".repeat(6_000) });
  const bytes = gzipSync(JSON.stringify(parent));
  writeFileSync(file("protected"), bytes);
  resetSessionInspectorForTests();
  setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: 10_000 });
  expect(getCapturedSessionTurn("protected", "keep")?.rawBodyJson).toBeUndefined();
  setSessionInspectorMemoryLimitsForTests(null);
  updateSessionInspectorSettings({ maxSessions: 34, maxTurnsPerSession: 40, persistToDisk: false });
  const clock = spyOn(Date, "now").mockReturnValue(stamp - 5_000);
  try {
    capture("oldest", "first");
    clock.mockReturnValue(stamp + 5_000);
    for (let i = 0; i < 1024; i++) capture("group-" + Math.floor(i / 32), "pending-" + i);
  } finally { clock.mockRestore(); }
  expect(getCapturedSessionTurn("oldest", "first")?.inFlight).toBe(true);
  expect(getCapturedSessionTurn("group-31", "pending-1023")?.inFlight).toBe(true);

  const probe = spyOn(removal, "supportsSnapshotRemoval").mockReturnValue(false);
  try {
    const result = updateSessionInspectorSettings({ maxSessions: 33, enabled: false });
    expect(result.settings.enabled).toBe(false);
    expect(result.sessionCount).toBe(33);
    expect(getCapturedSessionDetail("oldest")).toBeNull();
    expect(getCapturedSessionTurn("protected", "keep")?.id).toBe("keep");
    expect(getCapturedSessionTurn("group-31", "pending-1023")?.inFlight).toBe(false);
    expect(readFileSync(file("protected"))).toEqual(bytes);
  } finally { probe.mockRestore(); }
});

test("a deferred live move leaves a different source generation intact", () => {
  capture("source", "sibling");
  capture("source", "moving", "original", true);
  const parent = saved("source");
  persist(false);
  capture("destination", "moving", "replacement");
  // Model a saved source with the same request fields and different move history.
  Object.assign(parent.session.turns[1]!, { priorCaptures: ["a".repeat(64)] });
  const previous = gzipSync(JSON.stringify(parent));
  writeFileSync(file("source"), previous);
  persist(true);
  finish("moving");
  expect(saved("destination").session.turns[0]?.status).toBe(200);
  expect(saved("source").session.turns.map(t => t.id)).toEqual(["sibling", "moving"]);
  expect(readFileSync(file("source"))).toEqual(previous);
  expect(deleteCapturedSession("destination")).toBe(true);
  expect(readFileSync(file("source"))).toEqual(previous);
});

test("count preflight accounts for the active turn removed by the same settings change", () => {
  let now = 1_780_000_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => ++now);
  try {
    capture("protected", "first");
    for (let i = 0; i < 10; i++) {
      capture("protected", "later-" + i, i === 9 ? "raw".repeat(3_000) : "next");
      finish("later-" + i);
    }
    populate(5);
  } finally { clock.mockRestore(); }
  const turn = getCapturedSessionTurn("protected", "later-9")!;
  expect(turn.rawBodyJson).toBeDefined();
  setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: expandedRetainedBytes(turn) - 16 });
  updateSessionInspectorSettings({ enabled: true });
  setSessionInspectorMemoryLimitsForTests(null);
  expect(getCapturedSessionTurn("protected", "later-9")?.rawBodyJson).toBeUndefined();
  expect(getCapturedSessionTurn("protected", "first")?.inFlight).toBe(true);
  const before = readFileSync(file("protected"));
  const probe = spyOn(removal, "supportsSnapshotRemoval").mockReturnValue(false);
  try {
    expect(() => updateSessionInspectorSettings({ maxSessions: 5, maxTurnsPerSession: 10 }))
      .toThrow(removal.SnapshotRemovalUnsupported);
    expect(getCapturedSessionTurn("protected", "first")?.inFlight).toBe(true);
    expect(readFileSync(file("protected"))).toEqual(before);
  } finally { probe.mockRestore(); }
});

for (const alreadySaved of [false, true]) {
  test.skipIf(!removal.supportsSnapshotRemoval())(`unsaved live move keeps the original until cleanup is verified (existing destination ${alreadySaved})`, async () => {
    if (alreadySaved) {
      capture("new", "sibling");
      finish("sibling");
    }
    capture("old", "moving", "fallback", true);
    const source = readFileSync(file("old"));
    const previous = alreadySaved ? readFileSync(file("new")) : undefined;
    persist(false);
    capture("new", "moving", "outbound");
    expect(getCapturedSessionTurn("new", "moving")?.inFlight).toBe(true);
    const reply = await deleteRequest("new");
    expect(reply?.status).toBe(409);
    expect(await reply?.json()).toEqual({ error: "session_delete_incomplete" });
    expect(readFileSync(file("old"))).toEqual(source);
    if (previous) expect(readFileSync(file("new"))).toEqual(previous);
    else expect(existsSync(file("new"))).toBe(false);
    expect(getCapturedSessionTurn("new", "moving")?.inFlight).toBe(true);

    persist(true);
    finish("moving");
    expect(existsSync(file("old"))).toBe(false);
    expect((await deleteRequest("new"))?.status).toBe(200);
    resetSessionInspectorForTests();
    expect(listCapturedSessions()).toHaveLength(0);
  });
}

test("a move confined to memory can be deleted without writing a snapshot", async () => {
  persist(false);
  capture("old", "moving", "fallback", true);
  capture("new", "moving", "outbound");
  expect((await deleteRequest("new"))?.status).toBe(200);
  expect(existsSync(file("old")) || existsSync(file("new"))).toBe(false);
  expect(listCapturedSessions()).toHaveLength(0);
});
