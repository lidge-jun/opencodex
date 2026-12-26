import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachSessionTurnResponse,
  captureSessionTurn,
  clearCapturedSessions,
  computeCacheCutoff,
  computePrefixDivergence,
  deleteCapturedSession,
  finalizeSessionTurn,
  getCapturedSessionDetail,
  getCapturedSessionTurn,
  getSessionInspectorSettingsState,
  isSessionInspectorEnabled,
  listCapturedSessions,
  parsePromptPayload,
  placeTurnInTree,
  resetSessionInspectorForTests,
  updateSessionInspectorSettings,
} from "../../src/session-inspector";
import {
  getSessionInspectorMemoryUsageForTests,
  setSessionInspectorDirHardenerForTests,
  setSessionInspectorLoadLimitsForTests,
  setSessionInspectorMemoryLimitsForTests,
  setSessionInspectorRetentionHookForTests,
} from "../../src/session-inspector/store";
import * as pathAttributes from "../../src/lib/private-sqlite-path";
import * as removal from "../../src/session-inspector/snapshot-removal";
import { withWindowsSnapshotRemoval } from "../../src/session-inspector/snapshot-removal-windows";
import {
  recordSessionInspectorPayload,
  rememberSessionInspectorIngress,
  wrapSessionInspectorResponse,
  type SessionInspectorLogContext,
} from "../../src/session-inspector/request-log-hook";
import { parseResponseJsonToBlocks, SseResponseAccumulator } from "../../src/session-inspector/response-capture";
import { markBodyNonPersistable } from "../../src/responses/state/body-policy";
import { requestTurnMetadata } from "../../src/server/responses/hard-lock-session-provenance";
import { normalizeLogConversationId } from "../../src/server/request-log-conversation";
import { handleSessionInspectorRoutes } from "../../src/server/management/session-inspector-routes";
import type { ManagementContext } from "../../src/server/management/context";
import type { OcxConfig } from "../../src/types";

let tempHome = "";
const prevHome = process.env.OPENCODEX_HOME;
const prevEnvFlag = process.env.OPENCODEX_SESSION_INSPECTOR;

function makeCtx(method: string, path: string, body?: unknown): ManagementContext {
  const url = new URL(`http://127.0.0.1:10101${path}`);
  const req = new Request(url.toString(), {
    method,
    ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  return {
    req,
    url,
    config: { port: 10101, providers: {} } as OcxConfig,
    deps: {},
    version: "test",
    principal: "admin-token",
    trustedLoopbackIngress: true,
    guiSessionIssuance: null,
    convergeCodexCatalog: async () => ({ status: "skipped", reason: "not-requested", retryable: false }),
    syncClaudeAgentDefsBestEffort: async () => {},
  };
}

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "ocx-session-inspector-"));
  process.env.OPENCODEX_HOME = tempHome;
  delete process.env.OPENCODEX_SESSION_INSPECTOR;
  resetSessionInspectorForTests();
});

afterEach(() => {
  resetSessionInspectorForTests();
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  if (prevEnvFlag === undefined) delete process.env.OPENCODEX_SESSION_INSPECTOR;
  else process.env.OPENCODEX_SESSION_INSPECTOR = prevEnvFlag;
  if (tempHome) rmSync(tempHome, { recursive: true, force: true });
});

describe("Session Inspector parser", () => {
  test("parses Anthropic Messages in exact cache prefix order (tools -> system -> messages) with cache_control and headings", () => {
    const body = {
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      cache_control: { type: "ephemeral", ttl: "5m" },
      tools: [
        { name: "read_file", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
        { name: "run_cmd", description: "Run shell command", input_schema: { type: "object" }, cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
      system: [
        {
          type: "text",
          text: "# Working principles\n\n## General\nAlways check tests before finishing.\n\n## Environment\nWindows PowerShell workspace with Bun runtime.\n\n<agents_md>\nFollow repository guidelines closely and keep diffs minimal and clean.\n</agents_md>",
          cache_control: { type: "ephemeral", ttl: "5m" },
        },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "Inspect the server code." }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Let me read the entry point first." },
            { type: "tool_use", id: "toolu_123", name: "read_file", input: { path: "src/index.ts" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_123", content: "export const ok = true;", cache_control: { type: "ephemeral" } },
          ],
        },
      ],
    };

    const parsed = parsePromptPayload(body, { wireFormatHint: "anthropic" });
    expect(parsed.wireFormat).toBe("anthropic");
    expect(parsed.automaticCacheControl).toEqual({ type: "ephemeral", ttl: "5m" });
    // Exact order: tools (0) -> system (1) -> user (2) -> thinking (3) -> tool-call (4) -> tool-result (5)
    expect(parsed.blocks.map(b => b.kind)).toEqual([
      "tool-definitions",
      "system",
      "user",
      "thinking",
      "tool-call",
      "tool-result",
    ]);
    expect(parsed.blocks[0]!.cacheControl).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(parsed.blocks[1]!.cacheControl).toEqual({ type: "ephemeral", ttl: "5m" });
    expect(parsed.blocks[1]!.headings?.map(h => h.title)).toEqual([
      "Working principles",
      "General",
      "Environment",
      "<agents_md>",
    ]);
    // Tool result resolves its tool name from the prior tool_use block!
    expect(parsed.blocks[5]!.toolName).toBe("read_file");
    expect(parsed.blocks[5]!.label).toBe("Tool Result: read_file");
    expect(parsed.breakpointBlockIndices).toEqual([0, 1, 5]);
  });

  test("parses OpenAI Responses payloads in wire order (instructions -> tools -> input)", () => {
    const body = {
      model: "gpt-5.4",
      instructions: "You are Codex.",
      tools: [{ type: "function", name: "shell", description: "Run shell" }],
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "List files" }] },
        { type: "function_call", call_id: "call_1", name: "shell", arguments: "{\"cmd\":\"ls\"}" },
        { type: "function_call_output", call_id: "call_1", output: "README.md\nsrc/" },
      ],
    };

    const parsed = parsePromptPayload(body, { wireFormatHint: "openai-responses" });
    expect(parsed.wireFormat).toBe("openai-responses");
    expect(parsed.blocks.map(b => b.kind)).toEqual([
      "system",
      "tool-definitions",
      "user",
      "tool-call",
      "tool-result",
    ]);
    expect(parsed.blocks[4]!.toolName).toBe("shell");
  });
});

describe("Session Inspector divergence, cache cutoff, and tree placement", () => {
  test("ignores sliding Anthropic cache_control breakpoints for append-only continuation, but flags content/tool edits", () => {
    const turn1 = parsePromptPayload({
      model: "claude-sonnet-4-6",
      tools: [{ name: "read", description: "Read file" }],
      system: [{ type: "text", text: "Base prompt", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "Hi", cache_control: { type: "ephemeral" } }] }],
    }, { wireFormatHint: "anthropic" });

    // Turn 2 moves cache_control from message 0 to message 2 (normal Anthropic caching!)
    const turn2 = parsePromptPayload({
      model: "claude-sonnet-4-6",
      tools: [{ name: "read", description: "Read file" }],
      system: [{ type: "text", text: "Base prompt", cache_control: { type: "ephemeral" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Hi" }] },
        { role: "assistant", content: [{ type: "text", text: "Hello!" }] },
        { role: "user", content: [{ type: "text", text: "Next question", cache_control: { type: "ephemeral" } }] },
      ],
    }, { wireFormatHint: "anthropic" });

    const div2 = computePrefixDivergence(
      { id: "t1", turnNumber: 1, blocks: turn1.blocks, settingsSnapshot: turn1.settingsSnapshot, settingsFingerprint: turn1.settingsFingerprint },
      { blocks: turn2.blocks, settingsSnapshot: turn2.settingsSnapshot, settingsFingerprint: turn2.settingsFingerprint },
    );
    expect(div2.status).toBe("append-only");

    // Turn 3 mutates a tool definition -> must flag tools-changed with exact tool name!
    const turn3 = parsePromptPayload({
      model: "claude-sonnet-4-6",
      tools: [{ name: "read", description: "Read file (updated description)" }],
      system: [{ type: "text", text: "Base prompt", cache_control: { type: "ephemeral" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Hi" }] },
        { role: "assistant", content: [{ type: "text", text: "Hello!" }] },
        { role: "user", content: [{ type: "text", text: "Next question" }] },
      ],
    }, { wireFormatHint: "anthropic" });

    const div3 = computePrefixDivergence(
      { id: "t2", turnNumber: 2, blocks: turn2.blocks, settingsSnapshot: turn2.settingsSnapshot, settingsFingerprint: turn2.settingsFingerprint },
      { blocks: turn3.blocks, settingsSnapshot: turn3.settingsSnapshot, settingsFingerprint: turn3.settingsFingerprint },
    );
    expect(div3.status).toBe("diverged");
    expect(div3.reason).toBe("tools-changed");
    expect(div3.firstDivergentBlockIndex).toBe(0);
    expect(div3.firstDivergentToolName).toBe("read");
  });

  test("estimates cache cutoff block calibrated against reported input tokens", () => {
    const parsed = parsePromptPayload({
      model: "claude-sonnet-4-6",
      system: "A".repeat(4000),
      messages: [
        { role: "user", content: "B".repeat(4000) },
        { role: "assistant", content: "C".repeat(4000) },
        { role: "user", content: "D".repeat(4000) },
      ],
    }, { wireFormatHint: "anthropic" });

    const cutoff = computeCacheCutoff({
      blocks: parsed.blocks,
      totalEstimatedTokens: parsed.totalEstimatedTokens,
      usage: { inputTokens: 4000, cacheReadInputTokens: 2000 },
      breakpointBlockIndices: parsed.breakpointBlockIndices,
    });
    expect(cutoff.confidence).toBe("reported");
    expect(cutoff.hitRate).toBe(0.5);
    expect(cutoff.estimatedCutoffBlockIndex).toBe(1);
  });

  test("keeps linear sessions on main trunk and branches only on genuine rewind/fork", () => {
    const makeTurn = (id: string, turnNumber: number, msgs: string[], existing: any[]) => {
      const parsed = parsePromptPayload({
        model: "gpt-5.4",
        instructions: "System",
        input: msgs.map((text, idx) => ({ type: "message", role: idx % 2 === 0 ? "user" : "assistant", content: text })),
      }, { wireFormatHint: "openai-responses" });
      const placed = placeTurnInTree(existing, parsed);
      const turn = {
        id,
        turnNumber,
        blocks: parsed.blocks,
        settingsSnapshot: parsed.settingsSnapshot,
        settingsFingerprint: parsed.settingsFingerprint,
        divergence: placed.divergence,
        tree: placed.tree,
      };
      return turn;
    };

    const turns: any[] = [];
    turns.push(makeTurn("t1", 1, ["u1"], turns));
    turns.push(makeTurn("t2", 2, ["u1", "a1", "u2"], turns));
    turns.push(makeTurn("t3", 3, ["u1", "a1", "u2", "a2", "u3", "a3", "u4"], turns));
    // Rewind back to turn 2 and take a completely different path
    turns.push(makeTurn("t4", 4, ["u1", "a1", "u2", "a2_alt", "u3_alt"], turns));

    expect(turns[0].tree.branchDepth).toBe(0);
    expect(turns[1].tree.branchDepth).toBe(0);
    expect(turns[2].tree.branchDepth).toBe(0);
    expect(turns[3].tree.parentTurnId).toBe("t2");
    expect(turns[3].tree.branchDepth).toBe(1);
    expect(turns[3].tree.isBranchPoint).toBe(true);
    expect(turns[3].tree.branchReason).toBe("fork");
  });
});

describe("Session Inspector store, persistence, redaction, and management API", () => {
  test("stays disabled by default and persists settings + sessions across reload when enabled", async () => {
    expect(isSessionInspectorEnabled()).toBe(false);
    captureSessionTurn({
      requestId: "ignored-1",
      conversationId: "conv-ignored",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      payloadSource: "outbound",
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "ignored" }] },
    });
    expect(listCapturedSessions()).toEqual([]);

    // Enable via management API
    const putRes = await handleSessionInspectorRoutes(makeCtx("PUT", "/api/session-inspector/settings", { enabled: true }));
    expect(putRes?.status).toBe(200);
    expect(isSessionInspectorEnabled()).toBe(true);

    // Capture a turn with an embedded synthetic token to verify redaction
    const syntheticSecret = ["sk", "ant", "api03", "testfixture12345678901234567890"].join("-");
    captureSessionTurn({
      requestId: "req-1",
      conversationId: "conv-alpha",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      client: "claude-code",
      wireFormatHint: "anthropic",
      payloadSource: "outbound",
      endpointUrl: "https://api.anthropic.com/v1/messages",
      body: {
        model: "claude-sonnet-4-6",
        system: [{ type: "text", text: "System instructions", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: `Do not leak ${syntheticSecret}` }],
      },
    });
    finalizeSessionTurn({
      requestId: "req-1",
      status: 200,
      durationMs: 1240,
      firstOutputMs: 310,
      usage: { inputTokens: 1200, outputTokens: 150, cacheReadInputTokens: 900, cacheCreationInputTokens: 300 },
    });

    // Simulate proxy restart (clear in-memory cache and reload from OPENCODEX_HOME)
    resetSessionInspectorForTests();
    expect(isSessionInspectorEnabled()).toBe(true);
    const reloaded = listCapturedSessions();
    expect(reloaded.length).toBe(1);
    expect(reloaded[0]!.id).toBe("conv-alpha");
    expect(reloaded[0]!.avgCacheHitRate).toBeCloseTo(0.75, 2);

    const detail = getCapturedSessionDetail("conv-alpha");
    expect(detail?.selectedTurn?.blocks[1]?.text).not.toContain("testfixture12345678901234567890");
    expect(getCapturedSessionTurn("conv-alpha", "req-1")?.status).toBe(200);

    // Verify management GET/DELETE/POST routes
    const listRes = await handleSessionInspectorRoutes(makeCtx("GET", "/api/session-inspector/sessions"));
    expect(listRes?.status).toBe(200);
    const listJson = await listRes!.json() as { sessions: unknown[] };
    expect(listJson.sessions.length).toBe(1);

    const detailRes = await handleSessionInspectorRoutes(makeCtx("GET", "/api/session-inspector/sessions/conv-alpha"));
    expect(detailRes?.status).toBe(200);

    const turnRes = await handleSessionInspectorRoutes(makeCtx("GET", "/api/session-inspector/sessions/conv-alpha/turns/req-1"));
    expect(turnRes?.status).toBe(200);

    const delRes = await handleSessionInspectorRoutes(makeCtx("DELETE", "/api/session-inspector/sessions/conv-alpha"));
    expect(delRes?.status).toBe(200);
    expect(deleteCapturedSession("conv-alpha")).toBe(false);
    expect(clearCapturedSessions()).toBe(0);
    expect(getSessionInspectorSettingsState().sessionCount).toBe(0);
  });

  test("captures final model response (thinking, assistant text, tool calls) across SSE and JSON protocols", async () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });

    // 1. OpenAI Responses SSE (streaming final turn with reasoning + tool call + assistant answer)
    const logCtx: SessionInspectorLogContext = {
      provider: "openai",
      model: "gpt-5.4",
      client: "pi",
      conversationId: "conv-resp-final",
    };
    recordSessionInspectorPayload(logCtx, {
      body: { model: "gpt-5.4", instructions: "Be helpful", input: [{ role: "user", content: "Ping google" }] },
      wireFormatHint: "openai-responses",
      payloadSource: "outbound",
    });

    const ssePayload = [
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          output: [
            { type: "reasoning", summary: [{ type: "summary_text", text: "Let us run ping." }] },
            { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: '{"command":"ping -n 1 google.com"}' },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ping succeeded in 12ms." }] },
          ],
        },
      })}\n\n`,
    ].join("");
    const rawResp = new Response(
      new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(ssePayload));
          ctrl.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
    );

    const wrapped = wrapSessionInspectorResponse(logCtx, rawResp, "openai-responses");
    const clientReceived = await wrapped.text();
    expect(clientReceived).toBe(ssePayload);

    const detail = getCapturedSessionDetail("conv-resp-final");
    expect(detail?.selectedTurn?.responseBlocks?.length).toBe(3);
    expect(detail?.selectedTurn?.responseBlocks?.[0]?.kind).toBe("thinking");
    expect(detail?.selectedTurn?.responseBlocks?.[1]?.kind).toBe("tool-call");
    expect(detail?.selectedTurn?.responseBlocks?.[1]?.toolName).toBe("bash");
    expect(detail?.selectedTurn?.responseBlocks?.[2]?.kind).toBe("assistant");
    expect(detail?.selectedTurn?.responseBlocks?.[2]?.text).toContain("Ping succeeded in 12ms.");

    // 2. Anthropic SSE accumulator (thinking + tool_use + text)
    const antAcc = new SseResponseAccumulator("anthropic");
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`);
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1" } })}\n\n`);
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_9", name: "read_file", input: {} } })}\n\n`);
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"README.md"}' } })}\n\n`);
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } })}\n\n`);
    antAcc.push(`data: ${JSON.stringify({ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Done." } })}\n\n`);
    const antBlocks = antAcc.finish(true);
    expect(antBlocks.map(b => b.kind)).toEqual(["thinking", "tool-call", "assistant"]);
    expect(antBlocks[1]?.toolName).toBe("read_file");
    expect(antBlocks[2]?.text).toBe("Done.");

    // 3. OpenAI Chat JSON extractor
    const chatBlocks = parseResponseJsonToBlocks({
      choices: [{
        message: {
          role: "assistant",
          reasoning_content: "Thinking through answer",
          content: "Final answer here",
          tool_calls: [{ id: "tc_1", type: "function", function: { name: "search", arguments: '{"q":"ocx"}' } }],
        },
      }],
    }, "openai-chat", true);
    expect(chatBlocks.map(b => b.kind)).toEqual(["thinking", "assistant", "tool-call"]);
    expect(chatBlocks[2]?.toolName).toBe("search");
  });

  test("extracts nested XML tag hierarchy with skill name hints and exact offsets", () => {
    const body = {
      model: "claude-sonnet-4-6",
      system: [
        "Intro guidance for agent.\n",
        "<available_skills>",
        "  <skill>",
        "    <name>audit-workbench-corrector</name>",
        "    <description>Check corrector quality in real Pi sessions.</description>",
        "    <location>I:\\Programming\\NBHarness\\SKILL.md</location>",
        "  </skill>",
        "  <skill>",
        "    <name>benchmark-nbharness-ui-input</name>",
        "    <description>Measure UI input responsiveness.</description>",
        "  </skill>",
        "</available_skills>",
      ].join("\n"),
      messages: [{ role: "user", content: "Hi" }],
    };
    const parsed = parsePromptPayload(body, { wireFormatHint: "anthropic" });
    const sysHeadings = parsed.blocks[0]?.headings ?? [];
    expect(sysHeadings.length).toBe(3);
    expect(sysHeadings[0]?.xmlTagName).toBe("available_skills");
    expect(sysHeadings[0]?.depth).toBe(0);
    expect(sysHeadings[1]?.xmlTagName).toBe("skill");
    expect(sysHeadings[1]?.depth).toBe(1);
    expect(sysHeadings[1]?.title).toBe("<skill> · audit-workbench-corrector");
    expect(sysHeadings[2]?.xmlTagName).toBe("skill");
    expect(sysHeadings[2]?.depth).toBe(1);
    expect(sysHeadings[2]?.title).toBe("<skill> · benchmark-nbharness-ui-input");
  });

  test("persists multi-turn sessions as deduplicated .json.gz, trims old rawBodyJson, and round-trips losslessly", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    const bigSystem = [
      "# Workspace System Prompt",
      "## Architecture",
      "A".repeat(12_000),
      "<available_skills>",
      "  <skill>",
      "    <name>storage-compaction</name>",
      "    <description>Verify deduplicated gzip storage preserves headings and blocks.</description>",
      "  </skill>",
      "</available_skills>",
    ].join("\n");
    const tools = [
      { name: "read_file", description: "Read a file from disk", input_schema: { type: "object", properties: { path: { type: "string" } } } },
      { name: "run_cmd", description: "Execute a command", input_schema: { type: "object", properties: { cmd: { type: "string" } } } },
    ];

    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (let i = 1; i <= 10; i++) {
      messages.push({ role: "user", content: `Turn ${i} user question with context ${"U".repeat(1200)}` });
      captureSessionTurn({
        requestId: `dedup-req-${i}`,
        conversationId: "conv-dedup-gz",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        wireFormatHint: "anthropic",
        payloadSource: "outbound",
        body: {
          model: "claude-sonnet-4-6",
          tools,
          system: [{ type: "text", text: bigSystem, cache_control: { type: "ephemeral" } }],
          messages: [...messages],
        },
      });
      finalizeSessionTurn({
        requestId: `dedup-req-${i}`,
        status: 200,
        durationMs: 250,
        usage: { inputTokens: 2000 + i * 200, outputTokens: 100 },
      });
      messages.push({ role: "assistant", content: `Turn ${i} assistant answer ${"R".repeat(800)}` });
    }

    const sessDir = join(tempHome, "session-inspector", "sessions");
    const files = readdirSync(sessDir);
    expect(files).toEqual(["conv-dedup-gz.json.gz"]);
    const gzSize = statSync(join(sessDir, "conv-dedup-gz.json.gz")).size;
    // 10 turns with a 12 KB system prompt + cumulative messages would be >400 KB raw JSON;
    // deduplicated + gzipped must stay tiny (<20 KB).
    expect(gzSize).toBeLessThan(20 * 1024);

    // Reload from disk and verify 100% structured fidelity across all 10 turns
    resetSessionInspectorForTests();
    const detail = getCapturedSessionDetail("conv-dedup-gz");
    expect(detail?.turns.length).toBe(10);
    const turn1 = getCapturedSessionTurn("conv-dedup-gz", "dedup-req-1");
    const turn10 = getCapturedSessionTurn("conv-dedup-gz", "dedup-req-10");
    expect(turn1?.blocks[0]?.kind).toBe("tool-definitions");
    expect(turn1?.blocks[0]?.tools?.map(t => t.name)).toEqual(["read_file", "run_cmd"]);
    expect(turn1?.blocks[1]?.text).toBe(bigSystem);
    expect(turn1?.blocks[1]?.headings?.length).toBeGreaterThanOrEqual(3);
    expect(turn1?.blocks[1]?.headings?.[0]?.id).toBe(`${turn1?.blocks[1]?.id}-h-0`);
    // Older turns drop rawBodyJson while keeping full structured blocks; latest 3 turns keep rawBodyJson.
    expect(turn1?.rawBodyJson).toBeUndefined();
    expect(turn10?.rawBodyJson).toBeDefined();
    expect(turn10?.blocks[1]?.text).toBe(bigSystem);
    expect(turn10?.blocks.length).toBeGreaterThan(turn1!.blocks.length);
  });

  test("automatically migrates legacy uncompressed .json session files to .json.gz on load without losing turns", () => {
    const inspectorRoot = join(tempHome, "session-inspector");
    const sessDir = join(inspectorRoot, "sessions");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      join(inspectorRoot, "settings.json"),
      JSON.stringify({ enabled: true, persistToDisk: true, maxSessions: 40, maxTurnsPerSession: 120, maxDiskMb: 64, redactSecrets: true }),
      "utf8",
    );

    const parsed = parsePromptPayload({
      model: "claude-sonnet-4-6",
      system: "Legacy system prompt ".repeat(200),
      messages: [{ role: "user", content: "Legacy user message" }],
    }, { wireFormatHint: "anthropic" });

    const legacySession = {
      id: "legacy-conv-1",
      title: "Legacy user message",
      startedAt: Date.now() - 60_000,
      lastActivityAt: Date.now() - 10_000,
      turns: Array.from({ length: 5 }, (_, idx) => ({
        id: `legacy-turn-${idx + 1}`,
        turnNumber: idx + 1,
        timestamp: Date.now() - (5 - idx) * 1000,
        inFlight: idx === 4,
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        wireFormat: "anthropic",
        payloadSource: "outbound",
        requestMetadata: parsed.requestMetadata,
        settingsSnapshot: parsed.settingsSnapshot,
        settingsFingerprint: parsed.settingsFingerprint,
        blocks: parsed.blocks,
        totalEstimatedTokens: parsed.totalEstimatedTokens,
        divergence: { status: idx === 0 ? "first" : "equal", sharedPrefixBlocks: parsed.blocks.length, parentTotalBlocks: parsed.blocks.length, overlapRatio: 1 },
        cacheCutoff: { cachedTokens: 0, confidence: "none", breakpointBlockIndices: [] },
        tree: { parentTurnId: idx === 0 ? null : `legacy-turn-${idx}`, branchId: "main", branchDepth: 0, isBranchPoint: false },
        rawBodyJson: JSON.stringify({ turn: idx + 1, pad: "X".repeat(20_000) }),
      })),
    };
    const legacyPath = join(sessDir, "legacy-conv-1.json");
    writeFileSync(legacyPath, JSON.stringify(legacySession), "utf8");
    const legacySize = statSync(legacyPath).size;

    resetSessionInspectorForTests();
    const list = listCapturedSessions();
    expect(list.length).toBe(1);
    expect(list[0]?.id).toBe("legacy-conv-1");
    expect(list[0]?.turnCount).toBe(5);
    expect(existsSync(legacyPath)).toBe(false);
    const gzPath = join(sessDir, "legacy-conv-1.json.gz");
    expect(existsSync(gzPath)).toBe(true);
    expect(statSync(gzPath).size).toBeLessThan(legacySize / 5);

    const turn5 = getCapturedSessionTurn("legacy-conv-1", "legacy-turn-5");
    expect(turn5?.inFlight).toBe(false);
    expect(turn5?.blocks[1]?.text).toBe("Legacy user message");
    // Turn 1 rawBodyJson trimmed on migration, turn 5 preserved
    expect(getCapturedSessionTurn("legacy-conv-1", "legacy-turn-1")?.rawBodyJson).toBeUndefined();
    expect(turn5?.rawBodyJson).toBeDefined();
  });

  test("keeps multiple multi-turn sessions under a tight maxDiskMb cap instead of evicting siblings", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true, maxDiskMb: 4, maxSessions: 50 });
    const sharedPrompt = "System policy rule ".repeat(500);
    for (let s = 1; s <= 12; s++) {
      for (let t = 1; t <= 8; t++) {
        captureSessionTurn({
          requestId: `multi-s${s}-t${t}`,
          conversationId: `multi-session-${s}`,
          provider: "openai",
          model: "gpt-5.4",
          wireFormatHint: "openai-responses",
          payloadSource: "outbound",
          body: {
            model: "gpt-5.4",
            instructions: sharedPrompt,
            input: Array.from({ length: t }, (_, k) => ({
              type: "message",
              role: "user",
              content: `Session ${s} turn ${k + 1} message body`,
            })),
          },
        });
      }
    }
    const state = getSessionInspectorSettingsState();
    expect(state.sessionCount).toBe(12);
    expect(state.storageBytes).toBeLessThan(4 * 1024 * 1024);
  });

  test("reconstructs Claude Code message-threads delta continuations and ignores volatile x-anthropic-billing-header", async () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });

    const betaHeaders = {
      "anthropic-beta": "claude-code-20250219,message-threads-2026-08-12",
      "user-agent": "claude-cli/2.1.335 (external, claude-desktop)",
    };

    // Turn 1: full thread creation (with billing header + real system + tools + user message)
    const logCtx1: SessionInspectorLogContext = {
      provider: "anthropic-native",
      model: "claude-opus-5-5",
      client: "claude_desktop",
    };
    recordSessionInspectorPayload(logCtx1, {
      wireFormatHint: "anthropic",
      payloadSource: "outbound",
      headers: betaHeaders,
      body: {
        model: "claude-opus-5-5",
        thread: { type: "create" },
        tools: [
          { name: "mcp__ptc__run_code", description: "Run code snippet", input_schema: { type: "object" } },
          { name: "Read", description: "Read file", input_schema: { type: "object" } },
        ],
        system: [
          { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.335; cch=b11fc; cc_prompt_id=p1" },
          { type: "text", text: "You are Claude Code, Anthropic's official CLI." },
          { type: "text", text: "Follow concise output guidelines." },
        ],
        messages: [
          { role: "user", content: [{ type: "text", text: "Investigate UI latency in NBHarness." }] },
        ],
      },
    });

    // Stream Turn 1 response carrying message.id + thinking + tool_use
    const sse1 = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_cc_turn1", model: "claude-opus-5-5", role: "assistant" } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Inspecting renderer IPC calls." } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_ptc_1", name: "mcp__ptc__run_code", input: {} } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"code":"ls"}' } })}\n\n`,
    ].join("");
    const resp1 = wrapSessionInspectorResponse(
      logCtx1,
      new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(sse1)); c.close(); },
      }), { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      "anthropic",
    );
    await resp1.text();

    // Turn 2: headerless delta continuation (NO conversationId, NO tools, ONLY new cch billing header + tool_result + user reminder)
    const logCtx2: SessionInspectorLogContext = {
      provider: "anthropic-native",
      model: "claude-opus-5-5",
      client: "claude_desktop",
    };
    recordSessionInspectorPayload(logCtx2, {
      wireFormatHint: "anthropic",
      payloadSource: "outbound",
      headers: betaHeaders,
      body: {
        model: "claude-opus-5-5",
        thread: { type: "continue", previous_message_id: "msg_cc_turn1" },
        system: [
          { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.335; cch=9f88e; cc_prompt_id=p1" },
        ],
        messages: [
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_ptc_1", content: "src/renderer/main.ts" },
              { type: "text", text: "Output style reminder." },
            ],
          },
        ],
      },
    });

    // Must stay grouped in the SAME single session via previous_message_id!
    const sessions = listCapturedSessions();
    expect(sessions.length).toBe(1);
    expect(sessions[0]!.turnCount).toBe(2);

    const detail = getCapturedSessionDetail(sessions[0]!.id);
    const turn2 = detail?.selectedTurn;
    expect(turn2).toBeDefined();
    expect(turn2!.continuation?.mode).toBe("anthropic-thread");
    expect(turn2!.continuation?.previousResponseId).toBe("msg_cc_turn1");
    // Must stay on main trunk with append-only (NO false system-changed / tools-changed break!)
    expect(turn2!.divergence.status).toBe("append-only");
    expect(turn2!.tree.branchId).toBe("main");
    expect(turn2!.tree.branchDepth).toBe(0);

    // Full reconstructed wire order: tools -> Billing Header -> System #1 -> System #2 -> User -> Thinking -> Tool Call -> Tool Result -> User
    expect(turn2!.blocks.map(b => b.kind)).toEqual([
      "tool-definitions",
      "system",
      "system",
      "system",
      "user",
      "thinking",
      "tool-call",
      "tool-result",
      "user",
    ]);
    expect(turn2!.blocks[0]!.inheritedFromThread).toBe(true);
    expect(turn2!.blocks[1]!.label).toBe("Billing Header");
    expect(turn2!.blocks[1]!.volatileHeader).toBe(true);
    expect(turn2!.blocks[1]!.text).toContain("cch=9f88e");
    expect(turn2!.blocks[2]!.label).toBe("System #1");
    expect(turn2!.blocks[2]!.inheritedFromThread).toBe(true);
    expect(turn2!.blocks[3]!.label).toBe("System #2");
    // Tool result resolves real tool name from Turn 1's captured responseBlocks!
    expect(turn2!.blocks[7]!.toolName).toBe("mcp__ptc__run_code");
    expect(turn2!.blocks[7]!.label).toBe("Tool Result: mcp__ptc__run_code");
    expect(turn2!.blocks[7]!.inheritedFromThread).toBeUndefined();
  });

  test("reconstructs OpenAI Responses previous_response_id continuations and repairs legacy delta sessions on load", async () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });

    // OpenAI Responses previous_response_id test
    const ctx1: SessionInspectorLogContext = { provider: "openai", model: "gpt-5.4", client: "codex" };
    recordSessionInspectorPayload(ctx1, {
      wireFormatHint: "openai-responses",
      payloadSource: "outbound",
      body: {
        model: "gpt-5.4",
        instructions: "You are Codex.",
        tools: [{ type: "function", name: "shell", description: "Run shell" }],
        input: [{ type: "message", role: "user", content: "Check git status" }],
      },
    });
    const respJson = new Response(JSON.stringify({
      id: "resp_oai_1",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Working tree is clean." }] }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
    const wrapped = wrapSessionInspectorResponse(ctx1, respJson, "openai-responses");
    const delivered = new Response(wrapped.body, { headers: wrapped.headers });
    expect(await delivered.json()).toMatchObject({ id: "resp_oai_1" });

    const ctx2: SessionInspectorLogContext = { provider: "openai", model: "gpt-5.4", client: "codex" };
    recordSessionInspectorPayload(ctx2, {
      wireFormatHint: "openai-responses",
      payloadSource: "outbound",
      body: {
        model: "gpt-5.4",
        previous_response_id: "resp_oai_1",
        input: [{ type: "message", role: "user", content: "Now run tests." }],
      },
    });

    const list = listCapturedSessions();
    expect(list.length).toBe(1);
    const detail = getCapturedSessionDetail(list[0]!.id);
    expect(detail?.turns.length).toBe(2);
    expect(detail?.selectedTurn?.continuation?.mode).toBe("openai-previous-response");
    // Responses chains input/output items. Top-level instructions and tools belong to that request.
    expect(detail?.selectedTurn?.blocks.map(b => b.kind)).toEqual(["user", "assistant", "user"]);
    expect(detail?.selectedTurn?.divergence.reason).toBe("system-changed");

    // Legacy persisted Claude Code delta session auto-repair on reload
    expect(deleteCapturedSession(list[0]!.id)).toBe(true);
    const sessDir = join(tempHome, "session-inspector", "sessions");
    mkdirSync(sessDir, { recursive: true });
    const t1Parsed = parsePromptPayload({
      model: "claude-opus-5-5",
      tools: [{ name: "Bash", description: "Run bash" }],
      system: [
        { type: "text", text: "x-anthropic-billing-header: cc_version=2.1; cch=aaa11" },
        { type: "text", text: "Real Claude system prompt." },
      ],
      messages: [{ role: "user", content: "First question" }],
    }, {
      wireFormatHint: "anthropic",
      headers: { "anthropic-beta": "message-threads-2026-08-12" },
    });
    const t2Parsed = parsePromptPayload({
      model: "claude-opus-5-5",
      system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1; cch=bbb22" }],
      messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "tu_9", content: "ok" }] }],
    }, {
      wireFormatHint: "anthropic",
      headers: { "anthropic-beta": "message-threads-2026-08-12" },
    });

    const legacyDeltaSession = {
      id: "legacy-cc-delta",
      title: "First question",
      startedAt: Date.now() - 5000,
      lastActivityAt: Date.now(),
      turns: [
        {
          id: "t1",
          turnNumber: 1,
          timestamp: Date.now() - 5000,
          inFlight: false,
          provider: "anthropic-native",
          model: "claude-opus-5-5",
          wireFormat: "anthropic",
          payloadSource: "outbound",
          requestMetadata: t1Parsed.requestMetadata,
          settingsSnapshot: t1Parsed.settingsSnapshot,
          settingsFingerprint: t1Parsed.settingsFingerprint,
          blocks: t1Parsed.blocks,
          responseBlocks: [{
            id: "resp-0",
            index: 0,
            section: "response",
            sectionIndex: 0,
            kind: "tool-call",
            role: "assistant",
            label: "Tool Call: Bash",
            toolName: "Bash",
            toolCallId: "tu_9",
            text: '{"command":"pwd"}',
            preview: "Bash({\"command\":\"pwd\"})",
            estimatedTokens: 12,
            cumulativeEstimatedTokens: 12,
            contentHash: "resp-hash-1",
            wireHash: "resp-hash-1",
          }],
          totalEstimatedTokens: t1Parsed.totalEstimatedTokens,
          divergence: { status: "first", sharedPrefixBlocks: 0, parentTotalBlocks: 0, overlapRatio: 1 },
          cacheCutoff: { cachedTokens: 0, confidence: "none", breakpointBlockIndices: [] },
          tree: { parentTurnId: null, branchId: "main", branchDepth: 0, isBranchPoint: false },
        },
        {
          id: "t2",
          turnNumber: 2,
          timestamp: Date.now() - 1000,
          inFlight: false,
          provider: "anthropic-native",
          model: "claude-opus-5-5",
          wireFormat: "anthropic",
          payloadSource: "outbound",
          requestMetadata: t2Parsed.requestMetadata,
          settingsSnapshot: t2Parsed.settingsSnapshot,
          settingsFingerprint: t2Parsed.settingsFingerprint,
          blocks: t2Parsed.blocks,
          totalEstimatedTokens: t2Parsed.totalEstimatedTokens,
          divergence: { status: "diverged", reason: "tools-changed", sharedPrefixBlocks: 0, parentTotalBlocks: 4, overlapRatio: 0 },
          cacheCutoff: { cachedTokens: 0, confidence: "none", breakpointBlockIndices: [] },
          tree: { parentTurnId: "t1", branchId: "branch-1", branchDepth: 1, isBranchPoint: true },
        },
      ],
    };
    writeFileSync(join(sessDir, "legacy-cc-delta.json"), JSON.stringify(legacyDeltaSession), "utf8");

    resetSessionInspectorForTests();
    const repaired = getCapturedSessionDetail("legacy-cc-delta");
    expect(repaired?.selectedTurn?.id).toBe("t2");
    expect(repaired?.selectedTurn?.continuation?.mode).toBe("inferred-delta");
    expect(repaired?.selectedTurn?.blocks.map(b => b.kind)).toEqual([
      "tool-definitions",
      "system",
      "system",
      "user",
      "tool-call",
      "tool-result",
    ]);
    expect(repaired?.selectedTurn?.blocks[5]?.toolName).toBe("Bash");
    expect(repaired?.selectedTurn?.divergence.status).toBe("append-only");
    expect(repaired?.selectedTurn?.tree.branchId).toBe("main");
  });

  test("separates Codex subagents by thread-id, keeps turnNumber monotonic past cap, and ignores ephemeral Responses message IDs", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true, maxTurnsPerSession: 10 });

    const sharedSessionId = "01a2546f-521e-7132-82d7-de0ee82fcc82";
    const subThreadId = "01a25470-4d7b-7a53-a391-b9b4dc6da6b4";

    // Parent turn 1 (with additional_tools and an ephemeral item id)
    captureSessionTurn({
      requestId: "codex-p1",
      conversationId: "conv-codex-parent",
      provider: "openai",
      model: "gpt-6.2-sol",
      client: "codex_desktop",
      wireFormatHint: "openai-responses",
      payloadSource: "outbound",
      headers: { "session_id": sharedSessionId, "thread-id": sharedSessionId },
      body: {
        model: "gpt-6.2-sol",
        prompt_cache_key: sharedSessionId,
        input: [
          {
            type: "additional_tools",
            role: "developer",
            tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec", description: "Run JS" }] }],
          },
          { type: "message", id: "msg_ephemeral_1", status: "completed", role: "developer", content: [{ type: "input_text", text: "You are Codex." }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "Parent task step 1" }] },
        ],
      },
    });

    // Subagent turn 1 (shares session_id & prompt_cache_key, DIFFERENT thread-id!)
    captureSessionTurn({
      requestId: "codex-s1",
      conversationId: "conv-codex-parent",
      provider: "openai",
      model: "gpt-6.2-sol",
      client: "codex_desktop",
      wireFormatHint: "openai-responses",
      payloadSource: "outbound",
      headers: { "session_id": sharedSessionId, "thread-id": subThreadId },
      body: {
        model: "gpt-6.2-sol",
        prompt_cache_key: sharedSessionId,
        input: [
          { type: "message", role: "developer", content: [{ type: "input_text", text: "You are Codex." }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "Subagent worker task 1" }] },
        ],
      },
    });

    // Parent turn 2 (different ephemeral msg id on developer message, must NOT report message-edited!)
    captureSessionTurn({
      requestId: "codex-p2",
      conversationId: "conv-codex-parent",
      provider: "openai",
      model: "gpt-6.2-sol",
      client: "codex_desktop",
      wireFormatHint: "openai-responses",
      payloadSource: "outbound",
      headers: { "session_id": sharedSessionId, "thread-id": sharedSessionId },
      body: {
        model: "gpt-6.2-sol",
        prompt_cache_key: sharedSessionId,
        input: [
          {
            type: "additional_tools",
            role: "developer",
            tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec", description: "Run JS" }] }],
          },
          { type: "message", id: "msg_ephemeral_2", status: "in_progress", role: "developer", content: [{ type: "input_text", text: "You are Codex." }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "Parent task step 1" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "Parent task step 2" }] },
        ],
      },
    });

    const list = listCapturedSessions();
    expect(list.length).toBe(2);
    const parentSummary = list.find(s => !s.isSubagent);
    const subSummary = list.find(s => s.isSubagent);
    expect(parentSummary?.id).toBe("conv-codex-parent");
    expect(parentSummary?.turnCount).toBe(2);
    expect(parentSummary?.cacheBreakCount).toBe(0);
    expect(subSummary?.parentSessionId).toBe("conv-codex-parent");
    expect(subSummary?.subagentThreadId).toBe(subThreadId);
    expect(subSummary?.turnCount).toBe(1);

    const parentDetail = getCapturedSessionDetail("conv-codex-parent");
    expect(parentDetail?.selectedTurn?.blocks[0]?.kind).toBe("tool-definitions");
    expect(parentDetail?.selectedTurn?.blocks[0]?.label).toBe("Additional Tools (1)");
    expect(parentDetail?.selectedTurn?.divergence.status).toBe("append-only");

    // Exceed maxTurnsPerSession (10) and verify turnNumber stays strictly monotonic (#11, #12, #13 — never stuck!)
    for (let i = 3; i <= 13; i++) {
      captureSessionTurn({
        requestId: `codex-p${i}`,
        conversationId: "conv-codex-parent",
        provider: "openai",
        model: "gpt-6.2-sol",
        wireFormatHint: "openai-responses",
        payloadSource: "outbound",
        headers: { "session_id": sharedSessionId, "thread-id": sharedSessionId },
        body: {
          model: "gpt-6.2-sol",
          input: Array.from({ length: i }, (_, k) => ({
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `Step ${k + 1}` }],
          })),
        },
      });
    }
    const cappedDetail = getCapturedSessionDetail("conv-codex-parent");
    expect(cappedDetail?.turns.length).toBe(10);
    expect(cappedDetail?.turns.map(t => t.turnNumber)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });
});

describe("Session Inspector lineage", () => {
  beforeEach(() => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
  });

  const base = { model: "model", provider: "provider", payloadSource: "outbound" } as const;
  const reply = (id: string, text: string, responseId: string) =>
    attachSessionTurnResponse(id, parseResponseJsonToBlocks({
      output: [{ type: "message", content: [{ type: "output_text", text }] }],
    }, "openai-responses"), responseId);

  test("binds forks to the referenced turn, even with identical prompts, and leaves missing history disconnected", () => {
    for (const id of ["a", "b"]) {
      captureSessionTurn({ ...base, requestId: id, conversationId: "root", body: { input: "same" } });
      reply(id, id, "resp_" + id);
    }
    captureSessionTurn({ ...base, requestId: "c", conversationId: "root", body: { previous_response_id: "resp_a", input: "continue" } });
    captureSessionTurn({ ...base, requestId: "d", conversationId: "root", body: { previous_response_id: "missing", input: "delta" } });
    for (const reload of [false, true]) {
      if (reload) resetSessionInspectorForTests();
      const fork = getCapturedSessionTurn("root", "c")!;
      expect(fork.tree.parentTurnId).toBe("a");
      expect(fork.tree.branchReason).toBe("fork");
      expect(fork.divergence.parentTurnId).toBe("a");
      expect(fork.blocks.map(b => b.text)).toEqual(["same", "a", "continue"]);
      const missing = getCapturedSessionTurn("root", "d")!;
      expect(missing.blocks.map(b => b.text)).toEqual(["delta"]);
      expect(missing.tree.parentTurnId).toBeNull();
      expect(missing.continuation?.incomplete).toBe(true);
    }
  });

  test("matches an orphan result to the only response with its call ID, across a restart and an intervening turn", () => {
    for (const wireFormatHint of ["openai-responses", "anthropic"] as const) {
      const claude = wireFormatHint === "anthropic";
      const callId = "call-" + wireFormatHint;
      captureSessionTurn({ ...base, requestId: callId, wireFormatHint,
        body: claude ? { messages: [{ role: "user", content: "task" }] } : { input: "task" } });
      const parent = listCapturedSessions().find(s => s.title === "task" && s.wireFormats.includes(wireFormatHint))!;
      const output = claude ? { content: [{ type: "tool_use", id: callId, name: "Read", input: {} }] }
        : { output: [{ type: "function_call", call_id: callId, name: "Read", arguments: "{}" }] };
      attachSessionTurnResponse(callId, parseResponseJsonToBlocks(output, wireFormatHint));
      captureSessionTurn({ ...base, requestId: "other-" + callId, wireFormatHint, body: claude
        ? { messages: [{ role: "user", content: "other" }] } : { input: "other" } });
      resetSessionInspectorForTests();
      captureSessionTurn({ ...base, requestId: "result-" + callId, wireFormatHint, body: claude
        ? { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "ok" }] }] }
        : { input: [{ type: "function_call_output", call_id: callId, output: "ok" }] } });
      const turn = getCapturedSessionDetail(parent.id)?.selectedTurn;
      expect(turn?.tree.parentTurnId).toBe(callId);
      expect(turn?.continuation?.mode).toBe("inferred-delta");
      expect(turn?.blocks.map(b => b.kind)).toEqual(["user", "tool-call", "tool-result"]);
      expect(turn?.blocks.at(-1)?.toolName).toBe("Read");
    }
  });

  test("a beta header alone never splices a standalone Messages request into prior history", () => {
    for (const content of ["a", "b"]) {
      captureSessionTurn({ ...base, requestId: content, conversationId: "thread", wireFormatHint: "anthropic",
        headers: { "anthropic-beta": "message-threads-2026-08-12" },
        body: { ...(content === "a" ? { system: "initial" } : {}), messages: [{ role: "user", content }] } });
    }
    resetSessionInspectorForTests();
    expect(getCapturedSessionDetail("thread")?.selectedTurn?.blocks.map(b => b.text)).toEqual(["b"]);
  });

  test("keeps Claude Code teammates scoped to their session and links nested agents after wire translation", () => {
    for (const root of ["root", "second"]) {
      for (const agent of ["", "worker", "nested"]) {
        const ctx = { ...base, client: "claude-code", conversationId: root };
        recordSessionInspectorPayload(ctx, { payloadSource: "inbound-fallback",
          headers: { "X-Claude-Code-Session-Id": root, "X-Claude-Code-Agent-Id": agent,
            "X-Claude-Code-Parent-Agent-Id": agent === "nested" ? "worker" : "" },
          body: { messages: [{ role: "user", content: "inbound" }] } });
        recordSessionInspectorPayload(ctx, { payloadSource: "outbound", body: { input: agent || "main" } });
      }
    }
    resetSessionInspectorForTests();
    const list = listCapturedSessions();
    expect(list).toHaveLength(6);
    for (const root of ["root", "second"]) {
      const worker = list.find(s => s.parentSessionId === root)!;
      expect(worker.title).toBe("worker");
      expect(worker.turnCount).toBe(1);
      expect(list.find(s => s.parentSessionId === worker.id)?.title).toBe("nested");
    }
  });

  test("moves an inbound fallback when Codex lineage arrives later and never reuses a stale continuation", () => {
    captureSessionTurn({ ...base, requestId: "main", conversationId: "root", body: { input: "parent" } });
    reply("main", "answer", "resp");
    const ctx = { ...base, conversationId: "root" };
    recordSessionInspectorPayload(ctx, { payloadSource: "inbound-fallback", body: { previous_response_id: "resp", input: "delta" } });
    recordSessionInspectorPayload(ctx, { payloadSource: "outbound", headers: {
      "x-codex-parent-thread-id": "parent", "thread-id": "child", "session_id": "child",
    }, body: { input: "own task" } });
    expect(getCapturedSessionDetail("root")?.turns).toHaveLength(1);
    const child = listCapturedSessions().find(s => s.isSubagent)!;
    expect(child.parentSessionId).toBe("root");
    expect(getCapturedSessionDetail(child.id)?.selectedTurn?.continuation).toBeUndefined();
    expect(getCapturedSessionDetail(child.id)?.selectedTurn?.blocks.map(b => b.text)).toEqual(["own task"]);
  });

  test("does not capture marked in-memory bodies or their serialized adapter replacements", () => {
    const ctx = { ...base, conversationId: "root" };
    const body = { input: "private task" };
    markBodyNonPersistable(body);
    recordSessionInspectorPayload(ctx, { payloadSource: "inbound-fallback", body });
    recordSessionInspectorPayload(ctx, { payloadSource: "outbound", body: JSON.stringify(body) });
    expect(listCapturedSessions()).toHaveLength(0);
  });

  test("a shared cache key is not a parent, but a per-frame Codex spawn is", () => {
    const headers = new Headers({ "thread-id": "root", "x-codex-turn-metadata": JSON.stringify({
      thread_id: "stale", subagent_kind: "thread_spawn", parent_thread_id: "other",
    }) });
    const main = { ...base, conversationId: "root" };
    rememberSessionInspectorIngress(main, headers, () => requestTurnMetadata({}, headers, "websocket"));
    recordSessionInspectorPayload(main, { payloadSource: "outbound", headers, body: { prompt_cache_key: "cohort", input: "main" } });
    const child: SessionInspectorLogContext = { ...base, conversationId: "root" };
    rememberSessionInspectorIngress(child, new Headers(), () => requestTurnMetadata({ client_metadata: { "x-codex-turn-metadata": JSON.stringify({
      subagent_kind: "thread_spawn", thread_id: "worker", parent_thread_id: "root",
    }) } }, headers, "websocket"));
    recordSessionInspectorPayload(child, { payloadSource: "outbound", body: { input: "agent" } });
    const sub = listCapturedSessions().find(s => s.isSubagent)!;
    expect(sub.parentSessionId).toBe("root");
    expect(sub.subagentThreadId).toBe("worker");
    expect(getCapturedSessionDetail("root")?.summary.isSubagent).toBeUndefined();
    reply(child.sessionInspectorTurnId!, "done", "unique");
    captureSessionTurn({ ...base, conversationId: "root", requestId: "delta", body: { previous_response_id: "unique", input: "continue" } });
    expect(getCapturedSessionDetail(sub.id)?.selectedTurn?.blocks.map(b => b.text)).toEqual(["agent", "done", "continue"]);
    expect(getCapturedSessionDetail("root")?.turns).toHaveLength(1);
  });

  test("a cache key promoted to a routing session does not group unrelated requests or override a real thread", () => {
    const key = "shared-cohort";
    const headers = new Headers({ session_id: key });
    for (const input of ["first", "second", "third", "fourth"]) {
      const ctx = { ...base, conversationId: normalizeLogConversationId(key) };
      const metadata = input === "third" || input === "fourth" ? { thread_id: "real-thread" } : undefined;
      rememberSessionInspectorIngress(ctx, headers, () => metadata, key);
      recordSessionInspectorPayload(ctx, { payloadSource: "outbound", headers, body: { prompt_cache_key: key, input } });
    }
    const list = listCapturedSessions();
    expect(list.map(s => s.turnCount).sort()).toEqual([1, 1, 2]);
    expect(list.some(s => s.isSubagent)).toBe(false);
    expect(list.find(s => s.turnCount === 2)?.id).toBe(normalizeLogConversationId("real-thread")!);
  });

  test("ambiguous response IDs, other providers and independent identical first prompts cannot leak context", () => {
    for (const id of ["one", "two"]) {
      captureSessionTurn({ ...base, requestId: id, body: { input: "hello" } });
      reply(id, id, "duplicate");
    }
    expect(listCapturedSessions()).toHaveLength(2);
    const body = { previous_response_id: "duplicate", input: "new" };
    captureSessionTurn({ ...base, requestId: "orphan", body });
    captureSessionTurn({ ...base, requestId: "foreign", provider: "different", body });
    const newSessions = listCapturedSessions().filter(s => s.title === "new");
    expect(newSessions).toHaveLength(2);
    for (const s of newSessions) expect(getCapturedSessionDetail(s.id)?.selectedTurn?.continuation?.incomplete).toBe(true);
  });

  test("a late response repairs its delta without duplicating assistant output after a full replay", () => {
    const scoped = { ...base, conversationId: "root" };
    captureSessionTurn({ ...scoped, requestId: "one", body: { input: "start" } });
    captureSessionTurn({ ...scoped, requestId: "two", body: { previous_response_id: "one-id", input: "more" } });
    reply("two", "another", "two-id");
    finalizeSessionTurn({ requestId: "two", provider: "combo", status: 200, durationMs: 1 });
    captureSessionTurn({ ...scoped, requestId: "dependent", body: { previous_response_id: "two-id", input: "next" } });
    expect(getCapturedSessionTurn("root", "dependent")?.continuation?.incomplete).toBe(true);
    reply("one", "hello", "one-id");
    const dependent = getCapturedSessionTurn("root", "dependent")!;
    expect(dependent.blocks.map(b => b.text)).toEqual(["start", "hello", "more", "another", "next"]);
    expect(dependent.continuation?.incomplete).toBeUndefined();
    expect(getCapturedSessionTurn("root", "two")?.blocks.map(b => b.text)).toEqual(["start", "hello", "more"]);
    captureSessionTurn({ ...scoped, requestId: "three", body: {
      previous_response_id: "one-id", input: [
        { role: "user", content: "start" }, { role: "assistant", content: "hello" }, { role: "user", content: "again" },
      ],
    } });
    expect(getCapturedSessionTurn("root", "three")?.blocks.map(b => b.text)).toEqual(["start", "hello", "again"]);
  });

  test("expanded Responses replay preserves the causal edge on a translated wire without adding messages", () => {
    const chat = { ...base, wireFormatHint: "openai-chat" };
    const body = { messages: [{ role: "user", content: "old" }] };
    captureSessionTurn({ ...chat, requestId: "start", body });
    reply("start", "hello", "id-expanded");
    captureSessionTurn({ ...chat, requestId: "replay", replayedResponseId: "id-expanded", body: {
      messages: [...body.messages, { role: "assistant", content: "hello" }, { role: "user", content: "next" }],
    } });
    resetSessionInspectorForTests();
    expect(listCapturedSessions()).toHaveLength(1);
    const turn = getCapturedSessionDetail(listCapturedSessions()[0]!.id)?.selectedTurn;
    expect(turn?.tree.parentTurnId).toBe("start");
    expect(turn?.blocks.map(b => b.text)).toEqual(["old", "hello", "next"]);
    expect(turn?.continuation).toBeUndefined();
  });

  test("Responses conversation IDs survive object and string forms and disclose unavailable older context", () => {
    captureSessionTurn({ ...base, requestId: "one", body: { conversation: "conv_sample", input: "first" } });
    reply("one", "answer", "r-first");
    finalizeSessionTurn({ requestId: "one", status: 200, durationMs: 1 });
    captureSessionTurn({ ...base, requestId: "two", body: { conversation: { id: "conv_sample" }, input: "second" } });
    const sessions = listCapturedSessions();
    expect(sessions).toHaveLength(1);
    const turn = getCapturedSessionDetail(sessions[0]!.id)?.selectedTurn;
    expect(turn?.blocks.map(b => b.text)).toEqual(["first", "answer", "second"]);
    expect(turn?.continuation?.incomplete).toBe(true);
  });

  test("stream capture keeps initial IDs on large reads and resolves tool deltas by output_index", () => {
    const acc = new SseResponseAccumulator("openai-responses");
    const frame = (data: object) => "data: " + JSON.stringify(data) + "\r\n\r\n";
    acc.push(frame({ type: "response.created", response: { id: "preserved" } })
      + frame({ type: "unused", data: "x".repeat(513_000) })
      + frame({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "item", name: "Read", call_id: "c" } })
      + frame({ type: "response.function_call_arguments.delta", output_index: 1, delta: '{"path":"file"}' }));
    acc.push("data: " + "x".repeat(513_000) + "\r\n");
    acc.push("\r\n" + frame({ type: "response.function_call_arguments.delta", output_index: 1, delta: "after-gap" }));
    expect(acc.getUpstreamResponseId()).toBe("preserved");
    const blocks = acc.finish();
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.text).toContain("file");
    expect(blocks[0]?.text).toContain("after-gap");
  });

  test("keeps a single oversized response in memory without exceeding the disk limit", () => {
    updateSessionInspectorSettings({ maxDiskMb: 4 });
    captureSessionTurn({ ...base, requestId: "large", conversationId: "large", body: { input: "large" } });
    const blocks = parseResponseJsonToBlocks({ output: Array.from({ length: 32 }, () => ({
      type: "message", content: [{ type: "output_text", text: randomBytes(140_000).toString("base64") }],
    })) }, "openai-responses", false);
    attachSessionTurnResponse("large", blocks);
    expect(getCapturedSessionDetail("large")?.selectedTurn?.responseBlocks).toHaveLength(32);
    expect(getSessionInspectorSettingsState().storageBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    // A lower budget must also apply to already compacted sessions without raw bodies.
    updateSessionInspectorSettings({ maxDiskMb: 8 });
    finalizeSessionTurn({ requestId: "large", status: 200, durationMs: 1 });
    expect(getSessionInspectorSettingsState().storageBytes).toBeGreaterThan(4 * 1024 * 1024);
    expect(updateSessionInspectorSettings({ maxDiskMb: 4 }).storageBytes).toBe(0);
    expect(getCapturedSessionDetail("large")?.selectedTurn?.responseBlocks).toHaveLength(32);
  });

  test("bounds expanded request, session, store, and response capture memory", () => {
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: 24_000, maxSessionBytes: 48_000, maxTotalBytes: 72_000 });

    captureSessionTurn({ ...base, requestId: "normal", conversationId: "normal", body: { input: "ordinary prompt" } });
    expect(getCapturedSessionDetail("normal")?.selectedTurn?.blocks[0]?.text).toBe("ordinary prompt");

    captureSessionTurn({ ...base, requestId: "attack", conversationId: "attack", body: {
      input: Array.from({ length: 40 }, (_, index) => ({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `${index}:` + "A".repeat(1_000) }],
      })),
    } });
    expect(getCapturedSessionDetail("attack")).toBeNull();

    const record = (requestId: string, conversationId: string, input: string) => {
      captureSessionTurn({ ...base, requestId, conversationId, body: { input } });
      finalizeSessionTurn({ requestId, status: 200, durationMs: 1 });
    };
    for (let i = 0; i < 10; i++) record(`bounded-${i}`, "bounded", `${i}:` + "B".repeat(2_500));
    const bounded = getCapturedSessionDetail("bounded");
    expect(bounded?.summary.turnCount).toBeLessThan(10);
    expect(bounded?.selectedTurn?.id).toBe("bounded-9");

    for (let i = 0; i < 10; i++) record(`session-${i}`, `session-${i}`, "C".repeat(2_500));
    const usage = getSessionInspectorMemoryUsageForTests();
    expect(usage.totalBytes).toBeLessThanOrEqual(72_000);
    expect(Object.values(usage.sessionBytes).every(bytes => bytes <= 48_000)).toBe(true);

    captureSessionTurn({ ...base, requestId: "response", conversationId: "response", body: { input: "small" } });
    reply("response", "D".repeat(20_000), "resp-bounded");
    const responseTurn = getCapturedSessionDetail("response")?.selectedTurn;
    expect(responseTurn?.responseBlocks).toBeUndefined();
    expect(responseTurn?.responseCaptureOmitted).toBe(true);
    expect(responseTurn?.upstreamResponseId).toBe("resp-bounded");
  });

  test("memory-only eviction leaves an existing saved diagnostic intact", () => {
    updateSessionInspectorSettings({ persistToDisk: true });
    captureSessionTurn({ ...base, requestId: "saved", conversationId: "saved", body: { input: "saved prompt" } });
    finalizeSessionTurn({ requestId: "saved", status: 200, durationMs: 1 });
    const savedPath = join(tempHome, "session-inspector", "sessions", "saved.json.gz");
    const savedBytes = readFileSync(savedPath);
    const retained = getSessionInspectorMemoryUsageForTests().sessionBytes.saved!;
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: retained, maxSessionBytes: retained + 1_024, maxTotalBytes: retained + 1_024 });

    captureSessionTurn({ ...base, requestId: "new", conversationId: "new", body: { input: "new prompt" } });

    expect(getCapturedSessionDetail("new")?.selectedTurn?.blocks[0]?.text).toBe("new prompt");
    finalizeSessionTurn({ requestId: "new", status: 200, durationMs: 1 });
    expect(getCapturedSessionTurn("new", "new")?.status).toBe(200);
    expect(getCapturedSessionDetail("saved")).toBeNull();
    expect(readFileSync(savedPath)).toEqual(savedBytes);

    captureSessionTurn({ ...base, requestId: "saved-again", conversationId: "saved", body: { input: "later prompt" } });
    finalizeSessionTurn({ requestId: "saved-again", status: 200, durationMs: 1 });
    expect(getCapturedSessionDetail("saved")?.selectedTurn?.blocks[0]?.text).toBe("later prompt");
    expect(readFileSync(savedPath)).toEqual(savedBytes);
  });

  test("clear releases memory-only eviction state and the same conversation can save again", () => {
    const item = { ...base, conversationId: "returning" };
    captureSessionTurn({ ...item, requestId: "before", body: { input: "before" } });
    finalizeSessionTurn({ requestId: "before", status: 200, durationMs: 1 });
    const retained = getSessionInspectorMemoryUsageForTests().sessionBytes.returning!;
    const file = join(tempHome, "session-inspector", "sessions", "returning.json.gz");
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: retained, maxSessionBytes: retained + 1024, maxTotalBytes: retained + 1024 });
    captureSessionTurn({ ...base, requestId: "other", conversationId: "other", body: { input: "another" } });
    expect(getCapturedSessionDetail("returning")).toBeNull();
    expect(existsSync(file)).toBe(true);
    expect(clearCapturedSessions()).toBe(2);
    expect(existsSync(file)).toBe(false);
    setSessionInspectorMemoryLimitsForTests(null);
    captureSessionTurn({ ...item, requestId: "after", body: { input: "after" } });
    finalizeSessionTurn({ requestId: "after", status: 200, durationMs: 1 });
    resetSessionInspectorForTests();
    expect(getCapturedSessionDetail("returning")?.selectedTurn?.id).toBe("after");
  });

  test("a new capture cannot crowd out the only in-flight diagnostic", () => {
    updateSessionInspectorSettings({ persistToDisk: false });
    captureSessionTurn({ ...base, conversationId: "first", requestId: "first", body: { input: "first" } });
    const retained = getSessionInspectorMemoryUsageForTests().sessionBytes.first!;
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: retained + 1024, maxSessionBytes: retained + 1024, maxTotalBytes: retained + 1024 });
    captureSessionTurn({ ...base, conversationId: "second", requestId: "second", body: { input: "second" } });
    expect(getCapturedSessionDetail("second")).toBeNull();
    finalizeSessionTurn({ requestId: "first", status: 200, durationMs: 1 });
    expect(getCapturedSessionTurn("first", "first")?.status).toBe(200);
  });

  test("an ID-only attachment preserves captured output across reload", () => {
    captureSessionTurn({ ...base, conversationId: "late", requestId: "late", body: { input: "question" } });
    reply("late", "answer", "initial");
    attachSessionTurnResponse("late", [], "final");
    resetSessionInspectorForTests();
    const stored = getCapturedSessionTurn("late", "late")!;
    expect(stored.upstreamResponseId).toBe("final");
    expect(stored.responseBlocks?.map(block => block.text)).toEqual(["answer"]);
  });

  test("an over-budget ID-only update keeps the previous response and ID across reload", () => {
    captureSessionTurn({ ...base, conversationId: "late", requestId: "late", body: { input: "question" } });
    const answer = "answer".repeat(1_000);
    reply("late", answer, "initial");
    const retained = getSessionInspectorMemoryUsageForTests().sessionBytes.late!;
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: retained });
    attachSessionTurnResponse("late", [], "x".repeat(2_000));
    expect(getCapturedSessionTurn("late", "late")?.upstreamResponseId).toBe("initial");
    resetSessionInspectorForTests();
    const stored = getCapturedSessionTurn("late", "late")!;
    expect(stored.upstreamResponseId).toBe("initial");
    expect(stored.responseBlocks?.map(block => block.text)).toEqual([answer]);
    expect(stored.responseCaptureOmitted).toBeUndefined();
  });

  test("partial disk retention counts the surviving snapshot and keeps it protected", () => {
    updateSessionInspectorSettings({ persistToDisk: true, maxDiskMb: 8 });
    const dir = join(tempHome, "session-inspector", "sessions");
    mkdirSync(dir, { recursive: true });
    const first = join(dir, "first.json.gz");
    const legacy = join(dir, "first.json");
    const second = join(dir, "second.json.gz");
    const cap = 4 * 1024 * 1024;
    // Saved copies outside the loaded view. Removing only the legacy file is insufficient.
    writeFileSync(first, Buffer.alloc(cap, 1));
    writeFileSync(legacy, "{}");
    writeFileSync(second, Buffer.alloc(512, 2));
    utimesSync(first, 1_600_000_000, 1_600_000_000);
    for (const id of ["first", "second"]) {
      captureSessionTurn({ ...base, conversationId: id, requestId: id, body: { input: id } });
    }
    setSessionInspectorRetentionHookForTests(path => {
      if (path === first) throw new Error("busy");
    });
    const state = updateSessionInspectorSettings({ maxDiskMb: 4 });
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(second)).toBe(false);
    expect(state.storageBytes).toBe(cap);
    setSessionInspectorRetentionHookForTests();
    updateSessionInspectorSettings({ maxDiskMb: 8 });
    finalizeSessionTurn({ requestId: "first", status: 200, durationMs: 1 });
    expect(getCapturedSessionTurn("first", "first")?.status).toBe(200);
    expect(statSync(first).size).toBe(cap);
  });

  test.each([false, true])("a delayed move respects independent memory divergence (%s)", divergent => {
    captureSessionTurn({ ...base, conversationId: "source", requestId: "keep", body: { input: "keep" } });
    finalizeSessionTurn({ requestId: "keep", status: 200, durationMs: 1 });
    captureSessionTurn({ ...base, conversationId: "source", requestId: "moving", payloadSource: "inbound-fallback", body: { input: "earlier" } });
    const file = join(tempHome, "session-inspector", "sessions", "source.json.gz");
    const earlier = readFileSync(file);
    if (divergent) {
      setSessionInspectorMemoryLimitsForTests({ maxTotalBytes: getSessionInspectorMemoryUsageForTests().totalBytes - 1 });
    }
    updateSessionInspectorSettings({ persistToDisk: false });
    setSessionInspectorMemoryLimitsForTests(null);
    captureSessionTurn({ ...base, conversationId: "destination", requestId: "moving", body: { input: "later" } });
    expect(getCapturedSessionTurn("destination", "moving")?.blocks[0]?.text).toBe("later");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file)).toEqual(earlier);
    updateSessionInspectorSettings({ persistToDisk: true });
    captureSessionTurn({ ...base, conversationId: "source", requestId: "new", body: { input: "new" } });
    finalizeSessionTurn({ requestId: "moving", status: 200, durationMs: 1 });
    captureSessionTurn({ ...base, conversationId: "source", requestId: "after", body: { input: "after" } });
    resetSessionInspectorForTests();
    expect(!!getCapturedSessionTurn("source", "after")).toBe(!divergent);
    expect(!!getCapturedSessionTurn("source", "keep")?.rawBodyJson).toBe(true);
    expect(getCapturedSessionTurn("source", "keep")?.id).toBe("keep");
    expect(getCapturedSessionTurn("source", "new")?.id).toBe("new");
    expect(getCapturedSessionTurn("source", "moving")).toBeNull();
    expect(getCapturedSessionTurn("destination", "moving")?.status).toBe(200);
  });

  test("drops duplicate raw data before declining structured input or output", () => {
    const capture = (id: string, length: number) => captureSessionTurn({
      ...base, conversationId: id, requestId: id, body: { input: "i".repeat(length) },
    });
    capture("a", 8_000);
    const size = getSessionInspectorMemoryUsageForTests().sessionBytes.a!;
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: size - 4_000 });
    reply("a", "reply", "response");
    expect(getCapturedSessionTurn("a", "a")?.responseBlocks?.[0]?.text).toBe("reply");
    expect(getCapturedSessionTurn("a", "a")?.rawBodyJson).toBeUndefined();
    capture("b", 8_000);
    expect(getCapturedSessionTurn("b", "b")?.blocks[0]?.text?.length).toBe(8_000);
    expect(getCapturedSessionTurn("b", "b")?.rawBodyJson).toBeUndefined();
  });

  test.each(["maxSessionBytes", "maxTotalBytes"])("retains the response ID under %s pressure", limit => {
    captureSessionTurn({ ...base, conversationId: "id", requestId: "id", body: { input: "prompt" } });
    setSessionInspectorMemoryLimitsForTests({ [limit]: getSessionInspectorMemoryUsageForTests().totalBytes + 512 });
    reply("id", "x".repeat(4_000), "small");
    expect(getCapturedSessionTurn("id", "id")).toMatchObject({ upstreamResponseId: "small", responseCaptureOmitted: true });
  });

  test.each(["maxSessionBytes", "maxTotalBytes"])("drops duplicate input before output under %s pressure", limit => {
    captureSessionTurn({ ...base, conversationId: "raw", requestId: "raw", body: { input: "a".repeat(8_000) } });
    reply("raw", "short", "first");
    expect(getCapturedSessionTurn("raw", "raw")?.rawBodyJson).toBeDefined();
    setSessionInspectorMemoryLimitsForTests({ [limit]: getSessionInspectorMemoryUsageForTests().totalBytes + 500 });
    reply("raw", "b".repeat(2_000), "second");
    expect(getCapturedSessionTurn("raw", "raw")?.responseBlocks?.[0]?.text).toBe("b".repeat(2_000));
    expect(getCapturedSessionTurn("raw", "raw")?.rawBodyJson).toBeUndefined();
  });

  test.skipIf(!removal.supportsSnapshotRemoval())("combined reductions use original disk ordering", () => {
    for (let i = 0; i < 16; i++) {
      const conversationId = i < 11 ? "old" : "recent-" + i;
      captureSessionTurn({ ...base, conversationId, requestId: "id-" + i, body: { input: "text-" + i } });
    }
    const dir = join(tempHome, "session-inspector", "sessions");
    const old = join(dir, "old.json.gz");
    utimesSync(old, 1_600_000_000, 1_600_000_000);
    updateSessionInspectorSettings({ maxSessions: 5, maxTurnsPerSession: 10 });
    expect(existsSync(old)).toBe(false);
    expect(readdirSync(dir)).toHaveLength(5);
  });

  test.skipIf(!removal.supportsSnapshotRemoval())("protected snapshots follow explicit limits and exact disk-only deletion", () => {
    updateSessionInspectorSettings({ maxSessions: 5 });
    const capture = (id: string, requestId: string, finish = true) => {
      captureSessionTurn({ ...base, conversationId: id, requestId, body: { input: requestId } });
      if (finish) finalizeSessionTurn({ requestId, status: 200, durationMs: 1 });
    };
    for (let i = 0; i < 12; i++) capture("saved", "old-" + i);
    resetSessionInspectorForTests();
    setSessionInspectorMemoryLimitsForTests({ maxTotalBytes: 1 });
    expect(listCapturedSessions()).toEqual([]);
    setSessionInspectorMemoryLimitsForTests(null);
    capture("saved", "partial");
    for (let i = 0; i < 5; i++) capture("other-" + i, "req-" + i, false);
    expect(getCapturedSessionDetail("saved")).toBeNull();
    updateSessionInspectorSettings({ maxTurnsPerSession: 10 });
    const file = join(tempHome, "session-inspector", "sessions", "saved.json.gz");
    const saved = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")).session;
    expect(saved.turns).toHaveLength(10);
    expect(saved.turns[0].id).toBe("old-2");
    const mismatch = join(tempHome, "session-inspector", "sessions", "wrong.json.gz");
    writeFileSync(mismatch, readFileSync(file));
    expect(deleteCapturedSession("wrong")).toBe(false);
    expect(existsSync(mismatch)).toBe(true);
    expect(deleteCapturedSession("saved")).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(deleteCapturedSession("saved")).toBe(false);
    updateSessionInspectorSettings({ maxSessions: 6 });
    expect(updateSessionInspectorSettings({ maxSessions: 5 }).sessionCount).toBe(5);
    expect(readdirSync(join(tempHome, "session-inspector", "sessions"))).toHaveLength(5);
  });

  test("a full budget still allows an active capture to finish", () => {
    updateSessionInspectorSettings({ persistToDisk: false });
    captureSessionTurn({ ...base, requestId: "full", conversationId: "full", body: { input: "keep" } });
    const { totalBytes } = getSessionInspectorMemoryUsageForTests();
    setSessionInspectorMemoryLimitsForTests({ maxTotalBytes: totalBytes });
    finalizeSessionTurn({ requestId: "full", status: 200, durationMs: 4 });
    expect(getCapturedSessionTurn("full", "full")?.inFlight).toBe(false);
    expect(getSessionInspectorMemoryUsageForTests().totalBytes).toBeLessThanOrEqual(totalBytes);
    expect(getCapturedSessionTurn("full", "full")?.blocks[0]?.text).toBe("keep");
  });

  test("a rejected replacement preserves its prior turn and pending lookup", () => {
    const input = { ...base, requestId: "replace", conversationId: "replace" };
    captureSessionTurn({ ...input, payloadSource: "inbound-fallback", body: { input: "prior capture" } });
    const retained = getSessionInspectorMemoryUsageForTests().sessionBytes.replace!;
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: 30_000, maxSessionBytes: retained + 1_024, maxTotalBytes: 40_000 });
    captureSessionTurn({ ...input, body: { input: "X".repeat(5_000) } });

    const preserved = getCapturedSessionTurn("replace", "replace")!;
    expect(preserved.payloadSource).toBe("inbound-fallback");
    expect(preserved.blocks[0]?.text).toBe("prior capture");
    expect(preserved.inFlight).toBe(true);
    finalizeSessionTurn({ requestId: "replace", status: 204, durationMs: 2 });
    expect(getCapturedSessionTurn("replace", "replace")?.status).toBe(204);
  });

  test("delayed response repair remains within independent memory budgets", () => {
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: 24_000, maxSessionBytes: 48_000, maxTotalBytes: 72_000 });
    const scoped = { ...base, conversationId: "delayed" };
    captureSessionTurn({ ...scoped, requestId: "parent", body: { input: "start" } });
    captureSessionTurn({
      ...scoped,
      requestId: "child",
      body: { previous_response_id: "parent-response", input: "continue" },
    });
    expect(getCapturedSessionTurn("delayed", "child")?.continuation?.incomplete).toBe(true);

    reply("parent", "answer", "parent-response");

    expect(getCapturedSessionTurn("delayed", "child")?.blocks.map(block => block.text)).toEqual([
      "start", "answer", "continue",
    ]);
    const usage = getSessionInspectorMemoryUsageForTests();
    expect(usage.totalBytes).toBeLessThanOrEqual(72_000);
    expect(usage.sessionBytes.delayed).toBeLessThanOrEqual(48_000);
  });

  test("settings stop unfinished captures, and redaction keeps raw JSON parseable", () => {
    captureSessionTurn({ ...base, conversationId: "scoped", requestId: "first", body: {
      input: "test", api_key: "test-value", data: "data:image/png;base64," + "A".repeat(1200),
    } });
    updateSessionInspectorSettings({ enabled: false });
    expect(listCapturedSessions()[0]?.inFlightCount).toBe(0);
    const raw = JSON.parse(getCapturedSessionDetail("scoped")!.selectedTurn!.rawBodyJson!);
    expect(raw.api_key).toBe("[REDACTED]");
    expect(raw.data.length).toBeLessThan(80);
  });
});

describe("Session Inspector disk safety (#9681 carry review)", () => {
  const supportsDiskClear = removal.supportsSnapshotRemoval();
  const sessionsPath = () => join(process.env.OPENCODEX_HOME!, "session-inspector", "sessions");
  const capture = (conversationId: string) => {
    captureSessionTurn({
      requestId: `req-${conversationId}`,
      conversationId,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      wireFormatHint: "anthropic",
      payloadSource: "outbound",
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: `hello ${conversationId}` }] },
    });
    finalizeSessionTurn({ requestId: `req-${conversationId}`, status: 200, durationMs: 5 });
  };
  /** Rewrite a persisted snapshot under another session id, optionally padded with whitespace. */
  const copySnapshot = (from: string, to: string, padBytes = 0) => {
    const envelope = JSON.parse(gunzipSync(readFileSync(join(sessionsPath(), `${from}.json.gz`))).toString("utf8")) as { session: { id: string } };
    envelope.session.id = to;
    const path = join(sessionsPath(), `${to}.json.gz`);
    writeFileSync(path, gzipSync(Buffer.from(JSON.stringify(envelope) + " ".repeat(padBytes), "utf8")));
    return path;
  };
  afterEach(() => {
    setSessionInspectorLoadLimitsForTests(null);
    setSessionInspectorDirHardenerForTests(null);
  });

  test("hardens both storage directories before a snapshot is written", () => {
    const hardened: string[] = [];
    setSessionInspectorDirHardenerForTests(path => { hardened.push(path); });
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("conv-acl");
    expect(hardened).toContain(join(process.env.OPENCODEX_HOME!, "session-inspector"));
    expect(hardened).toContain(sessionsPath());
    expect(readdirSync(sessionsPath())).toContain("conv-acl.json.gz");
  });

  test("keeps captures in memory only when the directory cannot be hardened", () => {
    setSessionInspectorDirHardenerForTests(() => { throw new Error("acl unavailable"); });
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("conv-no-acl");
    expect(listCapturedSessions().map(session => session.id)).toEqual(["conv-no-acl"]);
    const written = existsSync(sessionsPath()) ? readdirSync(sessionsPath()).filter(file => file.endsWith(".json.gz")) : [];
    expect(written).toEqual([]);
  });

  test("skips a snapshot that inflates past the ceiling and loads the rest", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("conv-small");
    copySnapshot("conv-small", "conv-inflated", 2 * 1024 * 1024);
    setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 1024 * 1024 });
    resetSessionInspectorForTests();
    expect(listCapturedSessions().map(session => session.id)).toEqual(["conv-small"]);
  });

  test("leaves a saved snapshot intact when expanded-memory admission rejects it", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("conv-preserved");
    const path = join(sessionsPath(), "conv-preserved.json.gz");
    const saved = readFileSync(path);
    resetSessionInspectorForTests();
    setSessionInspectorMemoryLimitsForTests({ maxTurnBytes: 256, maxSessionBytes: 512, maxTotalBytes: 1_024 });

    expect(listCapturedSessions()).toEqual([]);
    expect(readFileSync(path)).toEqual(saved);
  });

  test.skipIf(!supportsDiskClear)("clear removes unloaded and legacy snapshots without clearing settings or unrelated files", async () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("conv-small");
    const dir = sessionsPath();
    const large = copySnapshot("conv-small", "conv-large", 2 * 1024 * 1024);
    setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 1024 * 1024 });
    resetSessionInspectorForTests();
    expect(listCapturedSessions().map(session => session.id)).toEqual(["conv-small"]);
    expect(existsSync(large)).toBe(true);
    writeFileSync(join(dir, "conv-legacy.json"), "{}");
    writeFileSync(join(dir, "conv-small.json"), "{}");
    writeFileSync(join(dir, "keep.txt"), "keep");
    writeFileSync(join(dir, "session.json.gz.tmp"), "pending");
    mkdirSync(join(dir, "keep.json"));
    const res = await handleSessionInspectorRoutes(makeCtx("POST", "/api/session-inspector/clear"));
    expect(res?.status).toBe(200);
    expect(await res?.json()).toMatchObject({ ok: true, cleared: 3 });
    expect(readdirSync(dir).sort()).toEqual(["keep.json", "keep.txt", "session.json.gz.tmp"]);
    setSessionInspectorLoadLimitsForTests(null);
    resetSessionInspectorForTests();
    expect(isSessionInspectorEnabled()).toBe(true);
    expect(listCapturedSessions()).toEqual([]);
    expect(clearCapturedSessions()).toBe(0);
  });

  test.skipIf(!supportsDiskClear)("unmanaged copies stay on disk without reappearing after clear and restart", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("conv-original");
    const dir = sessionsPath();
    const bytes = readFileSync(join(dir, "conv-original.json.gz"));
    const gzipCopy = join(dir, "conv-original.backup.json.gz");
    const legacyCopy = join(dir, "conv-original.backup.json");
    writeFileSync(gzipCopy, bytes);
    writeFileSync(legacyCopy, gunzipSync(bytes));
    mkdirSync(join(dir, "keep.json"));

    expect(clearCapturedSessions()).toBe(1);
    resetSessionInspectorForTests();
    expect(listCapturedSessions()).toEqual([]);
    expect(getSessionInspectorSettingsState().storageBytes).toBe(0);
    expect(readFileSync(gzipCopy)).toEqual(bytes);
    expect(readFileSync(legacyCopy)).toEqual(gunzipSync(bytes));
    expect(clearCapturedSessions()).toBe(0);
  });

  test("unmanaged copies cannot displace a valid snapshot or consume its disk budget", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true, maxSessions: 5 });
    capture("conv-kept");
    const path = join(sessionsPath(), "conv-kept.json.gz");
    const size = statSync(path).size;
    utimesSync(path, 1, 1);
    for (let i = 0; i < 5; i++) copySnapshot("conv-kept", `conv-${i}.backup`);

    resetSessionInspectorForTests();
    expect(listCapturedSessions().map(session => session.id)).toEqual(["conv-kept"]);
    expect(getSessionInspectorSettingsState().storageBytes).toBe(size);
  });

  test.skipIf(!supportsDiskClear)("a failed cold clear does not load surviving snapshots into the live store", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("cold-survivor");
    resetSessionInspectorForTests();

    expect(() => clearCapturedSessions(() => { throw new Error("locked"); })).toThrow("Could not clear all snapshots");
    expect(getCapturedSessionDetail("cold-survivor")).toBeNull();
    expect(listCapturedSessions()).toEqual([]);
    expect(getSessionInspectorSettingsState().hasStoredSnapshots).toBe(true);
    expect(clearCapturedSessions()).toBe(1);
    resetSessionInspectorForTests();
    expect(listCapturedSessions()).toEqual([]);
  });

  test.skipIf(!supportsDiskClear)("a partial clear continues past a failed file and forgets in-flight captures", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    for (const id of ["first", "second", "third"]) {
      captureSessionTurn({
        requestId: id, conversationId: id, provider: "anthropic", model: "claude-sonnet-4-6",
        wireFormatHint: "anthropic", payloadSource: "outbound",
        body: { messages: [{ role: "user", content: "previous" }] },
      });
    }
    expect(listCapturedSessions()).toHaveLength(3);
    const attempted: string[] = [];
    expect(() => clearCapturedSessions(path => {
      attempted.push(path);
      if (attempted.length === 2) throw new Error("simulated removal failure");
    })).toThrow("Could not clear all snapshots");
    expect(attempted).toHaveLength(3);
    expect(attempted.map(path => existsSync(path))).toEqual([false, true, false]);
    expect(listCapturedSessions()).toHaveLength(0);
    for (const requestId of ["first", "second", "third"]) {
      finalizeSessionTurn({ requestId, status: 200, durationMs: 1 });
    }
    expect(attempted.map(path => existsSync(path))).toEqual([false, true, false]);
    const removed = ["first", "second", "third"].find(id => attempted[0] === join(sessionsPath(), id + ".json.gz"))!;
    expect(removed).toBeDefined();
    capture(removed);
    resetSessionInspectorForTests();
    expect(getCapturedSessionDetail(removed)?.turns).toHaveLength(1);
    expect(clearCapturedSessions()).toBe(2);
    expect(readdirSync(sessionsPath())).toEqual([]);
  });

  test.skipIf(!supportsDiskClear)("a zero-byte managed snapshot remains clearable with no loaded sessions", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    writeFileSync(join(sessionsPath(), "empty.json.gz"), "");
    resetSessionInspectorForTests();
    expect(getSessionInspectorSettingsState()).toMatchObject({
      sessionCount: 0, storageBytes: 0, hasStoredSnapshots: true,
    });
    expect(clearCapturedSessions()).toBe(1);
    expect(getSessionInspectorSettingsState().hasStoredSnapshots).toBe(false);
  });

  test("an inaccessible snapshot directory cannot prevent clearing memory-only turns", async () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: false });
    capture("memory-only");
    expect(listCapturedSessions()).toHaveLength(1);
    const dir = sessionsPath();
    if (existsSync(dir)) renameSync(dir, join(tempHome, "original-sessions"));
    writeFileSync(dir, "preserve");
    const res = await handleSessionInspectorRoutes(makeCtx("POST", "/api/session-inspector/clear"));
    expect(res?.status).toBe(500);
    expect(await res?.json()).toEqual({ error: "session_clear_failed" });
    expect(listCapturedSessions()).toEqual([]);
    expect(readFileSync(dir, "utf8")).toBe("preserve");
  });

  test("clear refuses an invalid storage directory without exposing local paths", async () => {
    const dir = sessionsPath();
    mkdirSync(join(tempHome, "session-inspector"), { recursive: true });
    writeFileSync(dir, "preserve");
    const res = await handleSessionInspectorRoutes(makeCtx("POST", "/api/session-inspector/clear"));
    expect(res?.status).toBe(500);
    expect(await res?.json()).toEqual({ error: "session_clear_failed" });
    expect(readFileSync(dir, "utf8")).toBe("preserve");
  });

  test.skipIf(!supportsDiskClear).each(["session-inspector", "sessions"])("clear keeps its original %s directory and releases it for retry", level => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    const dir = level === "sessions" ? sessionsPath() : join(tempHome, "session-inspector");
    const saved = join(tempHome, "saved-store");
    const name = "demo.json";
    const file = join(sessionsPath(), name);
    writeFileSync(file, "original");
    let attempted = false;
    expect(() => clearCapturedSessions(() => {
      attempted = true;
      // Windows can refuse a rename while the directory is held.
      renameSync(dir, saved);
      mkdirSync(sessionsPath(), { recursive: true });
      writeFileSync(file, "replacement");
    })).toThrow();
    expect(attempted).toBe(true);
    if (existsSync(saved)) {
      expect(readFileSync(file, "utf8")).toBe("replacement");
      expect(readFileSync(join(saved, level === "sessions" ? "" : "sessions", name), "utf8")).toBe("original");
    } else {
      expect(process.platform).toBe("win32");
      expect(readFileSync(file, "utf8")).toBe("original");
      renameSync(dir, saved);
      renameSync(saved, dir);
    }
    expect(clearCapturedSessions()).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  test.skipIf(!supportsDiskClear)("clear enumerates more than one page of managed entries and leaves other types alone", () => {
    const dir = sessionsPath();
    mkdirSync(join(dir, "folder.json"), { recursive: true });
    writeFileSync(join(dir, "unrelated.txt"), "preserve");
    for (let i = 0; i < 300; i++) writeFileSync(join(dir, String(i).padStart(80, "a") + ".json"), "");
    expect(clearCapturedSessions()).toBe(300);
    expect(readdirSync(dir).sort()).toEqual(["folder.json", "unrelated.txt"]);
  });

  test.skipIf(process.platform !== "win32" || process.arch !== "x64")("Windows validates both pinned identities before enumeration", () => {
    const root = join(tempHome, "session-inspector");
    mkdirSync(sessionsPath(), { recursive: true });
    const inspector = statSync(root, { bigint: true });
    const sessions = statSync(sessionsPath(), { bigint: true });
    let visited = false;
    const visit = () => { visited = true; };
    expect(() => withWindowsSnapshotRemoval(tempHome, { dev: inspector.dev, ino: inspector.ino + 1n }, sessions, visit)).toThrow();
    expect(() => withWindowsSnapshotRemoval(tempHome, inspector, { dev: sessions.dev + 1n, ino: sessions.ino }, visit)).toThrow();
    expect(visited).toBe(false);
    withWindowsSnapshotRemoval(tempHome, inspector, sessions, visit);
    expect(visited).toBe(true);
  });

  test.skipIf(process.platform !== "win32" || process.arch !== "x64")("native reparse attributes keep ordinary-looking directories out of all three paths", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("tagged");
    resetSessionInspectorForTests();
    const probe = spyOn(pathAttributes, "isWindowsReparsePoint").mockImplementation(path => path === sessionsPath());
    try {
      expect(listCapturedSessions()).toEqual([]);
      expect(getSessionInspectorSettingsState().hasStoredSnapshots).toBe(false);
      expect(() => clearCapturedSessions()).toThrow("Invalid session storage directory");
      expect(existsSync(join(sessionsPath(), "tagged.json.gz"))).toBe(true);
    } finally { probe.mockRestore(); }
  });

  test.skipIf(process.platform !== "win32" || process.arch !== "x64")("clear and retry while another Windows reader holds a snapshot", async () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("reader");
    const file = join(sessionsPath(), "reader.json.gz");
    const fd = openSync(file, "r");
    try {
      const res = await handleSessionInspectorRoutes(makeCtx("POST", "/api/session-inspector/clear"));
      expect(res?.status).toBe(200);
      expect(readdirSync(sessionsPath())).not.toContain("reader.json.gz");
      expect(clearCapturedSessions()).toBe(0);
      resetSessionInspectorForTests();
      expect(listCapturedSessions()).toEqual([]);
      expect(getSessionInspectorSettingsState().hasStoredSnapshots).toBe(false);
    } finally { closeSync(fd); }
  });

  test("unsupported removal clears memory when a managed-looking directory is the only entry", async () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: false });
    capture("memory");
    expect(listCapturedSessions()).toHaveLength(1);
    const folder = join(sessionsPath(), "folder.json");
    mkdirSync(folder, { recursive: true });
    const support = spyOn(removal, "supportsSnapshotRemoval").mockReturnValue(false);
    try {
      const res = await handleSessionInspectorRoutes(makeCtx("POST", "/api/session-inspector/clear"));
      expect(res?.status).toBe(200);
      expect(await res?.json()).toMatchObject({ ok: true, cleared: 1 });
      expect(listCapturedSessions()).toEqual([]);
      expect(statSync(folder).isDirectory()).toBe(true);
    } finally { support.mockRestore(); }
  });

  test("the unsupported removal check rejects a replacement directory during the listing", () => {
    const dir = sessionsPath();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "saved.json"), "{}");
    const storage = removal.snapshotDirectory(dir)!;
    expect(() => storage.hasRegularSnapshot(() => {
      renameSync(dir, dir + "-original");
      mkdirSync(dir);
      return true;
    })).toThrow("Session storage changed");
    expect(readFileSync(join(dir + "-original", "saved.json"), "utf8")).toBe("{}");
  });

  test("unsupported removal returns a distinct error, clears memory and preserves files", async () => {
    expect(removal.supportsSnapshotRemoval("win32", "arm64")).toBe(false);
    expect(removal.supportsSnapshotRemoval("win32", "x64")).toBe(true);
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("saved");
    const file = join(sessionsPath(), "saved.json.gz");
    const original = readFileSync(file);
    const support = spyOn(removal, "supportsSnapshotRemoval").mockReturnValue(false);
    try {
      const res = await handleSessionInspectorRoutes(makeCtx("POST", "/api/session-inspector/clear"));
      expect(res?.status).toBe(501);
      expect(await res?.json()).toEqual({ error: "session_clear_unsupported" });
      expect(listCapturedSessions()).toEqual([]);
      expect(readFileSync(file)).toEqual(original);
    } finally { support.mockRestore(); }
  });

  test.skipIf(process.platform !== "win32" || process.arch !== "x64")("native reparse files stay out of loading and disk totals", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("tagged-file");
    resetSessionInspectorForTests();
    const file = join(sessionsPath(), "tagged-file.json.gz");
    const probe = spyOn(pathAttributes, "isWindowsReparsePoint").mockImplementation(path => path === file);
    try {
      expect(listCapturedSessions()).toEqual([]);
      expect(getSessionInspectorSettingsState()).toMatchObject({ storageBytes: 0, hasStoredSnapshots: false });
      expect(existsSync(file)).toBe(true);
    } finally { probe.mockRestore(); }
  });

  test("clear leaves a redirected snapshot directory untouched", async () => {
    const target = join(tempHome, "elsewhere");
    mkdirSync(target);
    const keep = join(target, "sample.json.gz");
    writeFileSync(keep, "keep");
    mkdirSync(join(tempHome, "session-inspector"));
    symlinkSync(target, sessionsPath(), process.platform === "win32" ? "junction" : "dir");
    expect(getSessionInspectorSettingsState()).toMatchObject({
      sessionCount: 0, storageBytes: 0, hasStoredSnapshots: false,
    });
    const res = await handleSessionInspectorRoutes(makeCtx("POST", "/api/session-inspector/clear"));
    expect(res?.status).toBe(500);
    expect(readFileSync(keep, "utf8")).toBe("keep");
  });

  test("a legacy split keeps the original snapshot if the child cannot be persisted", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("earlier");
    const path = join(sessionsPath(), "earlier.json.gz");
    const envelope = JSON.parse(gunzipSync(readFileSync(path)).toString("utf8"));
    delete envelope.session.lineageResolved;
    envelope.session.turns[0].requestMetadata._headers = {
      "x-codex-parent-thread-id": "earlier", "thread-id": "child",
    };
    const original = gzipSync(Buffer.from(JSON.stringify(envelope)));
    writeFileSync(path, original);
    setSessionInspectorDirHardenerForTests(() => { throw new Error("unavailable"); });
    resetSessionInspectorForTests();
    expect(listCapturedSessions().some(session => session.isSubagent)).toBe(true);
    expect(readFileSync(path)).toEqual(original);
  });

  test("capturing again after a bounded load leaves the skipped snapshot intact", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("source");
    const path = copySnapshot("source", "skipped", 2 * 1024 * 1024);
    const saved = readFileSync(path);
    setSessionInspectorLoadLimitsForTests({ maxDecompressedBytes: 1024 * 1024 });
    resetSessionInspectorForTests();
    expect(getCapturedSessionDetail("skipped")).toBeNull();
    capture("skipped");
    expect(getCapturedSessionDetail("skipped")?.selectedTurn?.id).toBe("req-skipped");
    expect(readFileSync(path).equals(saved)).toBe(true);
  });

  test("a redirected inspector root is excluded from snapshot counts, loading and clear", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true });
    capture("outside");
    const root = join(tempHome, "session-inspector");
    const other = join(tempHome, "original-inspector");
    renameSync(root, other);
    symlinkSync(other, root, process.platform === "win32" ? "junction" : "dir");
    resetSessionInspectorForTests();

    expect(getSessionInspectorSettingsState()).toMatchObject({
      sessionCount: 0, storageBytes: 0, hasStoredSnapshots: false,
    });
    expect(() => clearCapturedSessions()).toThrow("Invalid session storage directory");
    expect(existsSync(join(other, "sessions", "outside.json.gz"))).toBe(true);
  });

  test("reads only the newest maxSessions snapshots", () => {
    updateSessionInspectorSettings({ enabled: true, persistToDisk: true, maxSessions: 5 });
    capture("conv-0");
    const base = Date.now() / 1000;
    utimesSync(join(sessionsPath(), "conv-0.json.gz"), base - 100, base - 100);
    for (let index = 1; index <= 6; index++) {
      const path = copySnapshot("conv-0", `conv-${index}`);
      utimesSync(path, base - 100 + index, base - 100 + index);
    }
    resetSessionInspectorForTests();
    expect(listCapturedSessions().map(session => session.id).sort()).toEqual(["conv-2", "conv-3", "conv-4", "conv-5", "conv-6"]);
  });
});
