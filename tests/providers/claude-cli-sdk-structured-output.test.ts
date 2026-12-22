import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { ChildProcess } from "node:child_process";
import { clearClaudeCliSessionsForTests, createClaudeCliAdapter } from "../../src/adapters/claude-cli/adapter";
import { clearClaudeCliBinaryCache } from "../../src/adapters/claude-cli/profiles";
import { CLAUDE_STRUCTURED_OUTPUT_LIMITS } from "../../src/adapters/claude-cli/structured-output";
import {
  getClaudeCliSessionPoolSnapshotForTests,
  waitForPendingClaudeRetirementsForTests,
} from "../../src/adapters/claude-cli/session-pool";
import { resetOptionalShutdownHooksForTests } from "../../src/lib/optional-shutdown-hooks";
import type { OcxParsedRequest } from "../../src/types";
import {
  createInteractiveChild,
  makeOwner,
  makeParsed,
  makeProvider,
  runTurn,
  standardDeps,
  type InteractiveChild,
} from "../helpers/claude-cli-sdk-harness";

beforeEach(async () => {
  clearClaudeCliBinaryCache();
  await clearClaudeCliSessionsForTests();
  resetOptionalShutdownHooksForTests();
});

afterEach(async () => {
  await clearClaudeCliSessionsForTests();
  resetOptionalShutdownHooksForTests();
});

describe("structured-output persistent session retention", () => {
  const structuredRequest = (owner: ReturnType<typeof makeOwner>["owner"]): OcxParsedRequest => makeParsed({
    _acpResumeOwner: owner,
    options: { textFormat: { type: "json_schema", name: "answer", schema: {
      type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false,
    } } },
  });

  function structuredAdapter(
    ownerKey: string,
    output: string,
    children: InteractiveChild[],
    resultFields: Record<string, unknown> = {},
  ): ReturnType<typeof createClaudeCliAdapter> {
    return createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, _args) => {
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type === "user") {
            child.emitFrame({ type: "system", subtype: "init", session_id: `sess-${ownerKey}` });
            child.emitFrame({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: output } } });
            child.emitFrame({
              type: "result", subtype: "success", is_error: false, ...resultFields,
              session_id: `sess-${ownerKey}`, usage: { input_tokens: 4, output_tokens: 2 },
            });
          }
        });
        children.push(child);
        return child as unknown as ChildProcess;
      }),
    );
  }

  test("a non-conforming final answer releases the child and does not keep a session checkpoint", async () => {
    const { owner } = makeOwner("conv-structured-bad");
    const children: InteractiveChild[] = [];
    const adapter = structuredAdapter("conv-structured-bad", '{"answer":42}', children);
    const events = await runTurn(adapter, structuredRequest(owner));

    expect(events.filter(event => event.type === "text_delta")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
    expect(children[0]!.killed).toBe(true);
    expect(getClaudeCliSessionPoolSnapshotForTests()).toMatchObject({ keptCount: 0, liveCount: 0 });
  });

  test("a conforming structured completion remains reusable on the same session", async () => {
    const { owner } = makeOwner("conv-structured-ok");
    const children: InteractiveChild[] = [];
    const adapter = structuredAdapter("conv-structured-ok", '{"answer":"ok"}', children);
    const events = await runTurn(adapter, structuredRequest(owner));

    expect(events.filter(event => event.type === "text_delta")).toEqual([{ type: "text_delta", text: '{"answer":"ok"}' }]);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
    expect(children[0]!.killed).toBe(false);
    expect(getClaudeCliSessionPoolSnapshotForTests()).toMatchObject({ keptCount: 1, liveCount: 1 });
  });

  test("a truncated structured turn releases the child and does not keep a withheld checkpoint", async () => {
    const { owner } = makeOwner("conv-structured-truncated");
    const children: InteractiveChild[] = [];
    const adapter = structuredAdapter("conv-structured-truncated", '{"answer":"partial"}', children, { stop_reason: "max_tokens" });
    const events = await runTurn(adapter, structuredRequest(owner));

    expect(events.filter(event => event.type === "text_delta")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "max_tokens" });
    expect(children[0]!.killed).toBe(true);
    expect(getClaudeCliSessionPoolSnapshotForTests()).toMatchObject({ keptCount: 0, liveCount: 0 });
  });

  test("overflow before a parked tool call retains no session or workspace", async () => {
    const { owner } = makeOwner("conv-structured-overflow-tool");
    const children: InteractiveChild[] = [];
    let workspaceDir = "";
    const overflowText = "x".repeat(CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputBytes + 1);
    const adapter = createClaudeCliAdapter(
      makeProvider(),
      standardDeps((_file, args) => {
        workspaceDir = dirname(args[args.indexOf("--system-prompt-file") + 1]!);
        const child = createInteractiveChild(frame => {
          if (frame.type === "control_request" && (frame.request as Record<string, unknown>).subtype === "initialize") {
            child.emitFrame({
              type: "control_response",
              response: { subtype: "success", request_id: frame.request_id, response: {} },
            });
            return;
          }
          if (frame.type !== "user") return;
          child.emitFrame({
            type: "system", subtype: "init", session_id: "sess-overflow-tool",
            mcp_servers: [{ name: "opencodex", status: "connected" }],
          });
          child.emitFrame({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: overflowText } } });
          child.emitFrame({
            type: "stream_event",
            event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_overflow", name: "mcp__opencodex__read_file" } },
          });
          child.emitFrame({
            type: "stream_event",
            event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"README.md"}' } },
          });
          child.emitFrame({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
          child.emitFrame({ type: "stream_event", event: { type: "message_stop" } });
        });
        children.push(child);
        return child as unknown as ChildProcess;
      }),
    );
    const request = makeParsed({
      _acpResumeOwner: owner,
      options: { textFormat: { type: "json_schema", name: "answer", schema: {
        type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false,
      } } },
      context: {
        messages: [{ role: "user", content: "Read the file and answer.", timestamp: 0 }],
        tools: [{ name: "read_file", description: "Read a file", parameters: {
          type: "object", properties: { path: { type: "string" } }, required: ["path"],
        } }],
      },
    });
    const events = await runTurn(adapter, request);

    expect(events.filter(event => event.type === "text_delta")).toEqual([]);
    expect(events.find(event => event.type === "tool_call_start")).toMatchObject({
      type: "tool_call_start", id: "call_overflow", name: "read_file",
    });
    expect(events.some(event => event.type === "done")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", reason: "structured_output_not_conforming", retryable: false });
    expect(children[0]!.killed).toBe(true);
    expect(getClaudeCliSessionPoolSnapshotForTests()).toMatchObject({ keptCount: 0, liveCount: 0 });
    await waitForPendingClaudeRetirementsForTests();
    expect(existsSync(workspaceDir)).toBe(false);
  });
});
