import { describe, expect, test } from "bun:test";
import { AGY_CLIENT_TOOL_DISABLED_BUILTINS, agyDisabledTools, sessionNewFrame, sessionResumeFrame } from "../../src/adapters/agy-acp/acp";
import { run, script } from "../fixtures/agy-acp/harness";

describe("Antigravity session metadata", () => {
  for (const [version, tools] of [
    ["1.4.1", ["schedule"]], ["1.4.2", ["run_workflow", "schedule"]],
    ["1.4.5", ["run_workflow", "schedule"]], ["1.4.6", ["schedule"]],
    ["1.5.20", ["schedule"]],
  ] as const) test(`disabled tools for ${version}`, () => expect(agyDisabledTools(version)).toEqual(tools));

  test("merges metadata with either system prompt mode", () => {
    expect(sessionNewFrame(1, "/tmp", "hello", [], "antigravity_meta", "1.5.20")).toEqual({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp", mcpServers: [], _meta: { antigravity: { disabledTools: ["schedule"], systemPrompt: { append: "hello" } } } } });
    expect(sessionNewFrame(1, "/tmp", "hello", [], "session", "1.5.20")).toEqual({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp", mcpServers: [], _meta: { antigravity: { disabledTools: ["schedule"] } }, systemPrompt: { mode: "append", content: [{ type: "text", text: "hello" }] } } });
    expect(sessionResumeFrame(2, "s", "/tmp", [], "1.5.20")).toEqual({ jsonrpc: "2.0", id: 2, method: "session/resume", params: { sessionId: "s", cwd: "/tmp", mcpServers: [], _meta: { antigravity: { disabledTools: ["schedule"] } } } });
  });
  test("adapter disables agy's local built-ins on session/new without client tools", async () => {
    const result = await run(script());
    expect(result.sent.find(f => f.method === "session/new")?.params._meta).toEqual({ antigravity: { disabledTools: ["schedule", ...AGY_CLIENT_TOOL_DISABLED_BUILTINS] } });
  });
});
