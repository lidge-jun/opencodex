import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_CLIENT_TOOL_DISABLED_BUILTINS, agyDisabledTools, sessionNewFrame, sessionResumeFrame } from "../../src/adapters/agy-acp/acp";
import { clearKeptSessionsForTests } from "../../src/adapters/agy-acp/adapter";
import { createTurnWorkspace } from "../../src/adapters/agy-acp/process";
import { errorCode, parsed, run, script, terminal } from "../fixtures/agy-acp/harness";

afterEach(() => clearKeptSessionsForTests());

const shellTool = {
  name: "shell_command",
  description: "Run a shell command on the user's machine and return its output.",
  parameters: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
  },
};

function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "ocx-agy-9683-"));
  return fn(home).finally(() => rmSync(home, { recursive: true, force: true }));
}

describe("Issue #9683: built-in tool conflict prevention and refused-permission empty turn failure", () => {
  test("disables built-in local file, command, and subagent tools when client tools are staged while keeping search_web enabled", () => {
    const plain = agyDisabledTools("1.5.30", false);
    expect(plain).toEqual(["schedule"]);

    const withClient = agyDisabledTools("1.5.30", true);
    expect(withClient).toContain("schedule");
    for (const tool of ["read_file", "write_file", "edit_file", "run_command", "manage_task", "define_subagent", "invoke_subagent", "ask_question"]) {
      expect(withClient).toContain(tool);
    }
    expect(withClient).not.toContain("search_web");
    expect(AGY_CLIENT_TOOL_DISABLED_BUILTINS).not.toContain("search_web");

    const mcp = [{ name: "opencodex", command: "bun", args: [], env: [] }];
    const newFrame = sessionNewFrame(1, "/tmp", "sys", mcp, "session", "1.5.30");
    const resumeFrame = sessionResumeFrame(2, "s1", "/tmp", mcp, "1.5.30");
    const newDisabled = ((newFrame.params as Record<string, any>)._meta.antigravity.disabledTools) as string[];
    const resumeDisabled = ((resumeFrame.params as Record<string, any>)._meta.antigravity.disabledTools) as string[];
    expect(newDisabled).toEqual(withClient);
    expect(resumeDisabled).toEqual(withClient);
  });

  test("session/new carries built-in disabledTools and guidance against built-in local tools when client tools are staged", async () => {
    clearKeptSessionsForTests();
    await withTempHome(async home => {
      const request = parsed({
        context: {
          systemPrompt: ["You are a coding agent."],
          messages: [{ role: "user", content: "Read POLICY.md and summarize it." }],
          tools: [shellTool],
        },
      });
      const result = await run(script(undefined, { systemPrompt: "antigravity_meta" }), {
        parsed: request,
        deps: { createWorkspace: () => createTurnWorkspace(home) },
      });
      const sessionNew = result.sent.find(frame => frame.method === "session/new")!;
      const meta = (sessionNew.params as Record<string, any>)._meta.antigravity;
      expect(meta.disabledTools).toContain("read_file");
      expect(meta.disabledTools).toContain("run_command");
      expect(meta.disabledTools).not.toContain("search_web");
      expect(meta.systemPrompt.append).toContain("opencodex");
      expect(meta.systemPrompt.append).toContain("read_file");
    });
  });

  test("fails loudly with agy_acp_cancelled when a refused built-in permission ends with empty end_turn", async () => {
    clearKeptSessionsForTests();
    await withTempHome(async home => {
      let promptId: unknown;
      const request = parsed({
        context: {
          systemPrompt: ["You are a coding agent."],
          messages: [{ role: "user", content: "Read POLICY.md first." }],
          tools: [shellTool],
        },
      });
      const result = await run(script((frame, api) => {
        if (frame.method === "session/prompt") {
          promptId = frame.id;
          // Reproduce exact #9683 sequence: reasoning summary -> built-in read_file -> permission ask ->
          // adapter cancels permission -> read_file failed -> search_web failed -> end_turn with 0 text.
          api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reading POLICY.md first." } });
          api.notify({ sessionUpdate: "tool_call", toolCallId: "builtin-read-1", name: "read_file", status: "in_progress", rawInput: { Path: "/outside/POLICY.md" } });
          api.notify({ sessionUpdate: "tool_call_update", toolCallId: "builtin-read-1", name: "read_file", status: "pending" });
          api.request("perm-read-1", "session/request_permission", {
            sessionId: "s1",
            toolCall: { toolCallId: "builtin-read-1", name: "read_file", status: "pending", rawInput: { Path: "/outside/POLICY.md" } },
            options: [{ optionId: "allow_once", kind: "allow" }, { optionId: "reject_once", kind: "deny" }],
          });
          return true;
        }
        if (frame.id === "perm-read-1") {
          api.notify({ sessionUpdate: "tool_call_update", toolCallId: "builtin-read-1", name: "read_file", status: "failed" });
          api.notify({ sessionUpdate: "tool_call", toolCallId: "builtin-search-1", name: "search_web", status: "failed" });
          api.reply(promptId, { stopReason: "end_turn" });
          return true;
        }
      }, { resume: true }), {
        parsed: request,
        deps: { createWorkspace: () => createTurnWorkspace(home) },
      });

      expect(errorCode(result)).toBe("agy_acp_cancelled");
      expect(terminal(result)).toMatchObject([{
        type: "error",
        status: 502,
        code: "agy_acp_cancelled",
        message: expect.stringContaining("built-in tool permission refused"),
      }]);
    });
  });

  test("still succeeds when the model recovers after a refused built-in permission and emits assistant text", async () => {
    clearKeptSessionsForTests();
    let promptId: unknown;
    const result = await run(script((frame, api) => {
      if (frame.method === "session/prompt") {
        promptId = frame.id;
        api.request("perm-read-2", "session/request_permission", {
          sessionId: "s1",
          toolCall: { toolCallId: "builtin-read-2", name: "read_file", status: "pending", rawInput: { Path: "/outside/file.md" } },
        });
        return true;
      }
      if (frame.id === "perm-read-2") {
        api.notify({ sessionUpdate: "tool_call_update", toolCallId: "builtin-read-2", name: "read_file", status: "failed" });
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Here is the answer without reading that file." } });
        api.reply(promptId, { stopReason: "end_turn" });
        return true;
      }
    }));

    expect(terminal(result)).toMatchObject([{ type: "done" }]);
    expect(result.events.some(e => e.type === "text_delta" && e.text.includes("Here is the answer"))).toBe(true);
  });

  test("still succeeds when the model falls back to a staged client tool after a refused built-in permission", async () => {
    clearKeptSessionsForTests();
    await withTempHome(async home => {
      let promptId: unknown;
      const request = parsed({
        context: {
          systemPrompt: ["You are a coding agent."],
          messages: [{ role: "user", content: "Read POLICY.md." }],
          tools: [shellTool],
        },
      });
      const result = await run(script((frame, api) => {
        if (frame.method === "session/prompt") {
          promptId = frame.id;
          api.request("perm-read-3", "session/request_permission", {
            sessionId: "s1",
            toolCall: { toolCallId: "builtin-read-3", name: "read_file", status: "pending", rawInput: { Path: "/outside/POLICY.md" } },
          });
          return true;
        }
        if (frame.id === "perm-read-3") {
          api.batch([
            { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "builtin-read-3", name: "read_file", status: "failed" } } },
            { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "client-shell-1", name: "mcp_opencodex_shell_command", status: "in_progress", rawInput: { command: "cat POLICY.md" } } } },
            { jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } },
          ]);
          return true;
        }
      }), {
        parsed: request,
        deps: { createWorkspace: () => createTurnWorkspace(home) },
      });

      expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
      expect(result.events.find(e => e.type === "tool_call_start")).toMatchObject({ name: "shell_command" });
    });
  });
});
