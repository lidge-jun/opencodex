import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MessageBudget } from "../../src/messaging/budget";
import { HANDOFF_PREFIX, queueMcpHandoff } from "../../src/messaging/mcp-handoff-tools";
import { LocalMessageRpc } from "../../src/messaging/rpc";
import { LOCAL_TARGET, localFixtureThread, localMessagingFixture, LocalFixtureRpcError, NO_REPLY } from "../helpers/messaging-local";

/**
 * #9503: a peer agent (such as Antigravity) hands one task to an exact Codex thread that the
 * explicitly selected existing local App Server already has loaded, in the stated workspace.
 * Unloaded threads are refused with no turn started; nothing resumes, starts or falls back.
 */
type Fixture = ReturnType<typeof localMessagingFixture>;
const options = (f: Fixture, extra: Record<string, unknown> = {}) => ({ codex: "/unused", codexHome: f.codexHome, allowHandoff: true,
  handoffSocket: join(f.codexHome, "app-server-control/app-server-control.sock"), ...extra });
/** A real directory under the fixture root that the thread's stored cwd points at. */
function workspaceFixture(handler?: (call: { method: string; params: Record<string, unknown> }, workspace: string) => unknown,
  status = "idle") {
  let workspace = "";
  const f = localMessagingFixture(call => {
    const custom = handler?.(call, workspace);
    if (custom !== undefined) return custom;
    if (call.method === "thread/read") return { thread: { ...localFixtureThread(String(call.params.threadId)), cwd: workspace, status: { type: status } } };
    return undefined;
  });
  workspace = join(f.root, "work");
  mkdirSync(workspace);
  return { f, workspace };
}
const methods = (f: Fixture) => f.calls.map(c => c.method);
const lifecycle = (f: Fixture) => f.calls.some(c => ["thread/resume", "thread/start", "turn/start", "turn/steer"].includes(c.method));

describe.skipIf(process.platform === "win32")("explicit loaded-thread MCP handoff (#9503)", () => {
  test("a loaded thread in the same workspace receives the task once with a correlated client ID", async () => {
    for (const status of ["idle", "active"]) {
      const { f, workspace } = workspaceFixture(undefined, status);
      try {
        const r = await queueMcpHandoff(options(f), { threadId: LOCAL_TARGET, workspace, task: "Restate the acceptance criteria." });
        expect(r).toMatchObject({ status: "queued", threadId: LOCAL_TARGET, observedStatus: status, submissionId: "fixture-submission",
          processed: false, executionVerified: false });
        expect(methods(f)).toEqual(["initialize", "initialized", "thread/read", "thread/queue/add"]);
        const queued = f.calls.find(c => c.method === "thread/queue/add")!.params;
        expect(queued).toEqual({ threadId: LOCAL_TARGET, input: [{ type: "text", text: HANDOFF_PREFIX + "Restate the acceptance criteria." }],
          clientUserMessageId: (r as { clientMessageId: string }).clientMessageId });
        expect(f.calls.find(c => c.method === "thread/read")!.params).toEqual({ threadId: LOCAL_TARGET, includeTurns: false });
        expect(JSON.stringify(r)).not.toContain(workspace);
        expect(JSON.stringify(r)).not.toContain("must not be exposed");
        expect(f.failures).toEqual([]);
      } finally { await f.close(); }
    }
  });

  test("an unloaded thread is refused with no turn started and nothing queued", async () => {
    const { f, workspace } = workspaceFixture(undefined, "notLoaded");
    try {
      expect(await queueMcpHandoff(options(f), { threadId: LOCAL_TARGET, workspace, task: "run" })).toEqual({ status: "not_resumed",
        observedStatus: "notLoaded", threadId: LOCAL_TARGET, processed: false, executionVerified: false, error: { code: "not_loaded_no_turn_started" } });
      expect(methods(f)).toEqual(["initialize", "initialized", "thread/read"]);
      expect(lifecycle(f)).toBe(false);
    } finally { await f.close(); }
  });

  test("a different, missing or unreadable workspace is refused before any queue write", async () => {
    const { f, workspace } = workspaceFixture();
    const other = join(f.root, "other"); mkdirSync(other);
    try {
      for (const given of [other, join(f.root, "missing"), join(workspace, "sub")]) {
        expect(await queueMcpHandoff(options(f), { threadId: LOCAL_TARGET, workspace: given, task: "run" }))
          .toMatchObject({ status: "not_sent", error: { code: "handoff_workspace_mismatch" } });
      }
      expect(methods(f).filter(m => m === "thread/queue/add")).toEqual([]);
    } finally { await f.close(); }
    for (const cwd of [undefined, "relative", "/does/not/exist"]) {
      const g = workspaceFixture((call, workspace) => call.method === "thread/read"
        ? { thread: { ...localFixtureThread(), cwd, status: { type: "idle" } } } : undefined);
      try {
        expect(await queueMcpHandoff(options(g.f), { threadId: LOCAL_TARGET, workspace: g.workspace, task: "run" }))
          .toMatchObject({ status: "not_sent", error: { code: "handoff_workspace_mismatch" } });
        expect(methods(g.f)).not.toContain("thread/queue/add");
      } finally { await g.f.close(); }
    }
  });

  test("a linked workspace that resolves to the thread's directory is accepted; a linked look-alike is not", async () => {
    const { f, workspace } = workspaceFixture();
    const alias = join(f.root, "alias"); symlinkSync(workspace, alias);
    const decoy = join(f.root, "decoy"); mkdirSync(decoy); const decoyLink = join(f.root, "decoy-link"); symlinkSync(decoy, decoyLink);
    try {
      expect((await queueMcpHandoff(options(f), { threadId: LOCAL_TARGET, workspace: alias, task: "run" })).status).toBe("queued");
      expect((await queueMcpHandoff(options(f), { threadId: LOCAL_TARGET, workspace: decoyLink, task: "run" })).status).toBe("not_sent");
      expect(methods(f).filter(m => m === "thread/queue/add")).toHaveLength(1);
    } finally { await f.close(); }
  });

  test("missing and unhealthy threads are refused without queueing", async () => {
    const missing = workspaceFixture(call => call.method === "thread/read" ? new LocalFixtureRpcError(-32600, "PRIVATE thread not found") : undefined);
    try {
      const r = await queueMcpHandoff(options(missing.f), { threadId: LOCAL_TARGET, workspace: missing.workspace, task: "run" });
      expect(r).toMatchObject({ status: "not_sent", processed: false });
      expect(JSON.stringify(r)).not.toContain("PRIVATE");
      expect(methods(missing.f)).not.toContain("thread/queue/add");
    } finally { await missing.f.close(); }
    const sick = workspaceFixture(undefined, "systemError");
    try {
      expect(await queueMcpHandoff(options(sick.f), { threadId: LOCAL_TARGET, workspace: sick.workspace, task: "run" }))
        .toMatchObject({ status: "not_sent", error: { code: "handoff_target_unhealthy" } });
      expect(methods(sick.f)).not.toContain("thread/queue/add");
    } finally { await sick.f.close(); }
  });

  test("disabled grants, malformed input and a foreign server home connect to nothing or stop before thread lookup", async () => {
    const { f, workspace } = workspaceFixture();
    try {
      expect(await queueMcpHandoff({ ...options(f), allowHandoff: false }, { threadId: LOCAL_TARGET, workspace, task: "run" }))
        .toMatchObject({ status: "not_sent", error: { code: "handoff_disabled" } });
      expect(await queueMcpHandoff({ ...options(f), handoffSocket: undefined }, { threadId: LOCAL_TARGET, workspace, task: "run" }))
        .toMatchObject({ status: "not_sent", error: { code: "handoff_disabled" } });
      for (const raw of [{ threadId: "latest", workspace, task: "run" }, { threadId: LOCAL_TARGET, workspace: "relative", task: "run" },
        { threadId: LOCAL_TARGET, workspace, task: "  " }, { threadId: LOCAL_TARGET, workspace, task: "a\0b" },
        { threadId: LOCAL_TARGET, workspace, task: "x".repeat(16 * 1024) }, { threadId: LOCAL_TARGET, workspace, task: "run", model: "other" },
        { threadId: LOCAL_TARGET, task: "run" }]) {
        expect(await queueMcpHandoff(options(f), raw)).toMatchObject({ status: "not_sent", error: { code: "handoff_invalid_input" } });
      }
      expect(f.calls).toEqual([]);
      expect(await queueMcpHandoff({ ...options(f), codexHome: f.root }, { threadId: LOCAL_TARGET, workspace, task: "run" }))
        .toMatchObject({ status: "not_sent", error: { code: "handoff_home_mismatch" } });
      expect(f.calls.some(c => c.method.startsWith("thread/"))).toBe(false);
    } finally { await f.close(); }
  });

  test("uppercase UUIDs are normalized to the exact lowercase thread", async () => {
    const id = "abcdefab-cdef-4abc-8def-abcdefabcdef";
    const { f, workspace } = workspaceFixture();
    try {
      expect(await queueMcpHandoff(options(f), { threadId: id.toUpperCase(), workspace, task: "run" })).toMatchObject({ status: "queued", threadId: id });
      expect(f.calls.filter(c => c.method !== "initialize" && c.method !== "initialized").map(c => c.params.threadId)).toEqual([id, id]);
    } finally { await f.close(); }
  });

  test("a rejected queue is not_sent; a lost reply after the write is unknown and keeps the client ID", async () => {
    const rejected = workspaceFixture(call => call.method === "thread/queue/add" ? new LocalFixtureRpcError(-32000, "PRIVATE busy") : undefined);
    try {
      const r = await queueMcpHandoff(options(rejected.f), { threadId: LOCAL_TARGET, workspace: rejected.workspace, task: "run" });
      expect(r).toMatchObject({ status: "not_sent", error: { code: "queue_rejected" } });
      expect(r).not.toHaveProperty("clientMessageId");
      expect(JSON.stringify(r)).not.toContain("PRIVATE");
    } finally { await rejected.f.close(); }
    const lost = workspaceFixture(call => call.method === "thread/queue/add" ? NO_REPLY : undefined);
    try {
      const pending = queueMcpHandoff(options(lost.f), { threadId: LOCAL_TARGET, workspace: lost.workspace, task: "run" });
      const until = performance.now() + 5000;
      while (!lost.f.calls.some(c => c.method === "thread/queue/add") && performance.now() < until) await Bun.sleep(10);
      lost.f.closeConnections();
      const r = await pending;
      expect(r).toMatchObject({ status: "unknown", error: { code: "submission_unknown" } });
      expect(typeof (r as { clientMessageId?: string }).clientMessageId).toBe("string");
      expect(lost.f.calls.filter(c => c.method === "thread/queue/add")).toHaveLength(1);
    } finally { await lost.f.close(); }
  });

  test("default and resume-only connections have no handoff grant", async () => {
    const { f, workspace } = workspaceFixture();
    const budget = new MessageBudget();
    const plain = await LocalMessageRpc.connect(f.url, budget);
    const resume = await LocalMessageRpc.connectForResume(f.url, budget, f.codexHome);
    try {
      for (const rpc of [plain, resume]) {
        expect(await rpc.handoffTask(LOCAL_TARGET, workspace, "run", crypto.randomUUID())).toMatchObject({ status: "not_sent", error: { code: "handoff_disabled" } });
      }
      expect(f.calls.some(c => c.method === "thread/read" || c.method === "thread/queue/add")).toBe(false);
    } finally { plain.close(); resume.close(); budget.dispose(); await f.close(); }
  });

  test("a file is not a workspace even when the thread reports it", async () => {
    let file = "";
    const g = workspaceFixture(call => call.method === "thread/read" ? { thread: { ...localFixtureThread(), cwd: file, status: { type: "idle" } } } : undefined);
    file = join(g.f.root, "file"); writeFileSync(file, "");
    try {
      expect((await queueMcpHandoff(options(g.f), { threadId: LOCAL_TARGET, workspace: file, task: "run" })).status).toBe("not_sent");
      expect(methods(g.f)).not.toContain("thread/queue/add");
    } finally { await g.f.close(); }
  });
});
