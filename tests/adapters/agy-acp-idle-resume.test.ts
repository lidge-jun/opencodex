import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_TRUNCATION_NOTICE, acpPromptBlocks, buildAcpPrompt, MAX_ACP_PROMPT_BYTES, type AcpPromptStats } from "../../src/adapters/agy-acp/acp";
import { clearKeptSessionsForTests, createAgyAcpAdapter } from "../../src/adapters/agy-acp/adapter";
import { stageClientTools } from "../../src/adapters/agy-acp/client-tools";
import {
  AGY_IDLE_RESUME_CLARIFICATION,
  IdleReclaimedSessions,
  isFalseServerRestartNotice,
} from "../../src/adapters/agy-acp/idle-resume";
import { createTurnWorkspace } from "../../src/adapters/agy-acp/process";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import type { AdapterEvent, OcxParsedRequest, OcxTool } from "../../src/types";
import { FakeChild, methods, parsed, provider, run, script, terminal, type Frame } from "../fixtures/agy-acp/harness";
import { useAgyDefaultHome } from "../helpers/agy-default-home";

useAgyDefaultHome();

afterEach(() => clearKeptSessionsForTests());

describe("IdleReclaimedSessions and false server-restart notice matching", () => {
  test("records, consumes once, scopes by instance/profile key, and removes cleanly", () => {
    const reg = new IdleReclaimedSessions();
    reg.record("profile-a", "sess-1");
    expect(reg.take("profile-b", "sess-1")).toBe(false);
    expect(reg.take("profile-a", "sess-1")).toBe(true);
    expect(reg.take("profile-a", "sess-1")).toBe(false);

    reg.record("profile-a", "sess-2");
    reg.remove("profile-a", "sess-2");
    expect(reg.take("profile-a", "sess-2")).toBe(false);
  });

  test("matches only agy's exact generic stopped-due-to-server-restart notice shape", () => {
    expect(isFalseServerRestartNotice({
      sessionUpdate: "notice",
      title: "[Notice] All your subagents and background tasks have been stopped due to server restart.",
    })).toBe(true);
    expect(isFalseServerRestartNotice({
      sessionUpdate: "notice",
      title: "Runtime notice",
      description: "[Notice] All your background tasks have been stopped due to server restart. Please resume.",
    })).toBe(true);
    expect(isFalseServerRestartNotice({
      sessionUpdate: "notice",
      title: "Server restart scheduled for maintenance",
    })).toBe(false);
    expect(isFalseServerRestartNotice({
      sessionUpdate: "user_message_chunk",
      title: "[Notice] All your subagents and background tasks have been stopped due to server restart.",
    })).toBe(false);
  });
});

describe("Planned idle-reclaim resume handling end-to-end", () => {
  test("suppresses false server-restart notice and injects one-shot clarification after MAX_LIVE idle eviction", async () => {
    clearKeptSessionsForTests();
    let seq = 0;
    const sentPerSpawn: Frame[][] = [];
    const eventsPerTurn: AdapterEvent[][] = [];
    const adapter = createAgyAcpAdapter(provider, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.30" }),
      createWorkspace: async () => ({ dir: `/tmp/ocx-idle-${++seq}`, tmp: `/tmp/ocx-idle-${seq}/.tmp`, remove: async () => {} }),
      reap: async () => {},
      spawn: () => {
        const sent: Frame[] = [];
        sentPerSpawn.push(sent);
        const child = new FakeChild();
        let session = `sess-${sentPerSpawn.length}`;
        script((frame, api) => {
          if (frame.method === "session/new") {
            api.reply(frame.id, {
              sessionId: session,
              configOptions: [
                { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3.8-flash", options: [{ value: "gemini-3.8-flash", name: "gemini-3.8-flash" }] },
              ],
            });
            return true;
          }
          if (frame.method === "session/resume") {
            session = frame.params.sessionId;
            api.reply(frame.id, {
              sessionId: session,
              configOptions: [
                { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3.8-flash", options: [{ value: "gemini-3.8-flash", name: "gemini-3.8-flash" }] },
              ],
            });
            return true;
          }
          if (frame.method === "session/prompt") {
            if (sent.some(f => f.method === "session/resume")) {
              api.notify({
                sessionUpdate: "notice",
                title: "[Notice] All your subagents and background tasks have been stopped due to server restart.",
              }, session);
            }
            api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply-${eventsPerTurn.length}` } }, session);
            api.reply(frame.id, { stopReason: "end_turn" });
            return true;
          }
        }, { resume: true })(child, sent);
        return child as never;
      },
    });

    const invoke = async (req: OcxParsedRequest) => {
      const events: AdapterEvent[] = [];
      eventsPerTurn.push(events);
      await runWithRequestPeer({ local: true }, () => adapter.runTurn!(req, {
        headers: new Headers(),
        translatorBudget: undefined as never,
      }, event => events.push(event)));
      return events;
    };

    const owner0 = { key: "idle-reclaim-owner-0", signal: new AbortController().signal };
    const firstTurn = parsed({
      _acpResumeOwner: owner0,
      context: { systemPrompt: ["be brief"], messages: [{ role: "user", content: "turn-0" }] },
    });
    await invoke(firstTurn);

    // Open 8 more distinct live sessions to trigger planned MAX_LIVE (8) eviction of owner0's live child.
    for (let i = 1; i <= 8; i++) {
      await invoke(parsed({
        _acpResumeOwner: { key: `idle-reclaim-owner-${i}`, signal: new AbortController().signal },
        context: { systemPrompt: ["be brief"], messages: [{ role: "user", content: `other-${i}` }] },
      }));
    }

    // Resume owner0: its live child was cleanly idle-reclaimed, so a fresh child cold-resumes via session/resume.
    const resumedTurn = parsed({
      _acpResumeOwner: owner0,
      context: {
        systemPrompt: ["be brief"],
        messages: [
          { role: "user", content: "turn-0" },
          { role: "assistant", content: [{ type: "text", text: "reply-1" }] },
          { role: "user", content: "follow-up after idle reclaim" },
        ],
      },
    });
    const resumedEvents = await invoke(resumedTurn);
    const resumeSpawnSent = sentPerSpawn.at(-1)!;
    expect(resumeSpawnSent.map(f => f.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
    const promptBlocks = resumeSpawnSent.find(f => f.method === "session/prompt")!.params.prompt as Array<{ type: string; text?: string }>;
    expect(promptBlocks[0]!.text).toContain(AGY_IDLE_RESUME_CLARIFICATION);
    expect(promptBlocks.map(b => b.text ?? "").join("")).toContain("follow-up after idle reclaim");
    // False server-restart notice must be suppressed (no stray heartbeat emitted for it).
    expect(resumedEvents.filter(e => e.type === "heartbeat")).toHaveLength(0);
    expect(resumedEvents.at(-1)).toMatchObject({ type: "done" });

    // Turn 3 on the now-live resumed child must NOT repeat the one-shot clarification.
    const thirdTurn = parsed({
      _acpResumeOwner: owner0,
      context: {
        systemPrompt: ["be brief"],
        messages: [
          { role: "user", content: "turn-0" },
          { role: "assistant", content: [{ type: "text", text: "reply-1" }] },
          { role: "user", content: "follow-up after idle reclaim" },
          { role: "assistant", content: [{ type: "text", text: "reply-10" }] },
          { role: "user", content: "third turn" },
        ],
      },
    });
    await invoke(thirdTurn);
    const thirdPrompt = resumeSpawnSent.filter(f => f.method === "session/prompt").at(-1)!.params.prompt as Array<{ type: string; text?: string }>;
    expect(thirdPrompt.map(b => b.text ?? "").join("")).not.toContain(AGY_IDLE_RESUME_CLARIFICATION);
  });

  test("does not inject idle-resume clarification or suppress notices after an unexpected child exit", async () => {
    clearKeptSessionsForTests();
    const owner = { key: "unplanned-exit-owner", signal: new AbortController().signal };
    const first = await run(script((frame, api) => {
      if (frame.method === "session/prompt") {
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first reply" } });
        api.reply(frame.id, { stopReason: "end_turn" });
        api.exit(1);
        return true;
      }
    }, { resume: true }), {
      parsed: parsed({ _acpResumeOwner: owner, context: { systemPrompt: ["be brief"], messages: [{ role: "user", content: "hi" }] } }),
    });
    expect(terminal(first)).toMatchObject([{ type: "done" }]);

    const second = await run(script((frame, api) => {
      if (frame.method === "session/prompt") {
        api.notify({
          sessionUpdate: "notice",
          title: "[Notice] All your subagents and background tasks have been stopped due to server restart.",
        });
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "resumed reply" } });
        api.reply(frame.id, { stopReason: "end_turn" });
        return true;
      }
    }, { resume: true }), {
      parsed: parsed({
        _acpResumeOwner: owner,
        context: {
          systemPrompt: ["be brief"],
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: [{ type: "text", text: "first reply" }] },
            { role: "user", content: "next" },
          ],
        },
      }),
    });
    expect(methods(second)).toEqual(["initialize", "session/resume", "session/prompt"]);
    const promptBlocks = second.sent.find(f => f.method === "session/prompt")!.params.prompt as Array<{ type: string; text?: string }>;
    expect(promptBlocks.map(b => b.text ?? "").join("")).not.toContain(AGY_IDLE_RESUME_CLARIFICATION);
    // Unplanned cold resume keeps the notice frame's heartbeat instead of suppressing it.
    expect(second.events.some(e => e.type === "heartbeat")).toBe(true);
  });
});

describe("Prompt-cache stability and Issue #9344 long-conversation verification", () => {
  test("canonical MCP tool ordering keeps catalog, instruction, and live child identical across reordered tool arrays", async () => {
    clearKeptSessionsForTests();
    const toolA: OcxTool = { name: "alpha_tool", description: "Alpha", parameters: { type: "object", properties: {} } };
    const toolB: OcxTool = { name: "zeta_tool", description: "Zeta", parameters: { type: "object", properties: {} } };

    const dir1 = mkdtempSync(join(tmpdir(), "ocx-agy-order-1-"));
    const dir2 = mkdtempSync(join(tmpdir(), "ocx-agy-order-2-"));
    try {
      const staged1 = await stageClientTools(parsed({ context: { systemPrompt: ["sys"], messages: [{ role: "user", content: "hi" }], tools: [toolB, toolA] } }), dir1);
      const staged2 = await stageClientTools(parsed({ context: { systemPrompt: ["sys"], messages: [{ role: "user", content: "hi" }], tools: [toolA, toolB] } }), dir2);
      expect(readFileSync(join(dir1, "client-tools.json"), "utf8")).toBe(readFileSync(join(dir2, "client-tools.json"), "utf8"));
      expect(staged1.instruction).toBe(staged2.instruction);
    } finally {
      rmSync(dir1, { recursive: true, force: true });
      rmSync(dir2, { recursive: true, force: true });
    }

    // Reordering the same tools between turns must keep the live child instead of spawning a fresh process.
    const home = mkdtempSync(join(tmpdir(), "ocx-agy-live-order-"));
    try {
      let spawns = 0;
      const sentAll: Frame[] = [];
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.30" }),
        createWorkspace: () => createTurnWorkspace(home),
        reap: async () => {},
        spawn: () => {
          spawns++;
          const child = new FakeChild();
          script(undefined, { resume: true, systemPrompt: "antigravity_meta" })(child, sentAll);
          return child as never;
        },
      });
      const owner = { key: "canonical-tool-order", signal: new AbortController().signal };
      await runWithRequestPeer({ local: true }, () => adapter.runTurn!(parsed({
        _acpResumeOwner: owner,
        context: { systemPrompt: ["sys"], messages: [{ role: "user", content: "turn 1" }], tools: [toolB, toolA] },
      }), { headers: new Headers(), translatorBudget: undefined as never }, () => {}));
      await runWithRequestPeer({ local: true }, () => adapter.runTurn!(parsed({
        _acpResumeOwner: owner,
        context: {
          systemPrompt: ["sys"],
          messages: [
            { role: "user", content: "turn 1" },
            { role: "assistant", content: [{ type: "text", text: "hello" }] },
            { role: "user", content: "turn 2" },
          ],
          tools: [toolA, toolB],
        },
      }), { headers: new Headers(), translatorBudget: undefined as never }, () => {}));

      expect(spawns).toBe(1);
      expect(sentAll.filter(f => f.method === "session/new")).toHaveLength(1);
      expect(sentAll.filter(f => f.method === "session/prompt")).toHaveLength(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("Issue #9344: long tool-heavy conversation preserves follow-up turn under replay clipping and sends delta on live reuse", () => {
    const filler = Array.from({ length: 15 }, (_, i) => [
      { role: "assistant" as const, content: [{ type: "toolCall" as const, id: `c${i}`, name: "shell_command", arguments: { i } }] },
      { role: "toolResult" as const, toolCallId: `c${i}`, toolName: "shell_command", isError: false, content: `TOOL_OUT_${i}_` + "x".repeat(16_000) },
    ]).flat();
    const longRequest = {
      context: {
        messages: [
          { role: "user", content: "TURN_1_INITIAL_QUESTION" },
          ...filler,
          { role: "assistant", content: [{ type: "text", text: "TURN_1_FINAL_ANSWER" }] },
          { role: "user", content: "<environment_context><cwd>/repo</cwd></environment_context>" },
          { role: "user", content: "TURN_2_SHORT_FOLLOWUP_QUESTION" },
        ],
      },
    } as unknown as OcxParsedRequest;

    const stats: AcpPromptStats[] = [];
    const blocks = acpPromptBlocks(longRequest, false, undefined, s => stats.push(s));
    const rendered = blocks.map(b => b.type === "text" ? b.text : "").join("");
    expect(rendered.startsWith(ACP_TRUNCATION_NOTICE)).toBe(true);
    expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
    expect(rendered).toContain("TURN_2_SHORT_FOLLOWUP_QUESTION");
    expect(rendered).toContain("TURN_1_FINAL_ANSWER");
    expect(stats).toHaveLength(1);
    expect(stats[0]!.latestUserPreserved).toBe(true);
    expect(stats[0]!.latestUserClipped).toBe(false);
    expect(stats[0]!.blocksDropped).toBeGreaterThan(0);

    // Direct buildAcpPrompt matches exact budget invariant too.
    expect(buildAcpPrompt(longRequest, false)).toContain("TURN_2_SHORT_FOLLOWUP_QUESTION");
  });

  test("Issue #9344: prompt-delivery diagnostic records a resumed delta below budget without clipping", async () => {
    const { setDebugSettings, clearDebugSettings } = await import("../../src/lib/debug-settings");
    const { getDebugLogEntries, resetDebugLogBufferForTests } = await import("../../src/lib/debug-log-buffer");
    clearKeptSessionsForTests();
    setDebugSettings({ debug: true });
    resetDebugLogBufferForTests();
    try {
      const owner = { key: "prompt-delivery-resume-9344", signal: new AbortController().signal };
      const firstRun = await run(script(undefined, { resume: true }), {
        parsed: parsed({
          _acpResumeOwner: owner,
          context: { messages: [{ role: "user", content: "FIRST_TURN_CONTENT" }] },
        }),
      });
      expect(terminal(firstRun)).toEqual([{ type: "done" }]);
      const firstDeliveryLine = getDebugLogEntries().find(e => e.line.includes(":prompt-delivery]"));
      expect(firstDeliveryLine).toBeDefined();
      expect(JSON.parse(firstDeliveryLine!.line.split("] ")[1]!)).toMatchObject({
        mode: "full-replay",
        blocksTotal: 1,
        blocksKept: 1,
        blocksDropped: 0,
        blocksClipped: 0,
        latestUserPreserved: true,
        latestUserClipped: false,
        images: 0,
      });

      resetDebugLogBufferForTests();
      const followUp = "FOLLOW_UP_SENTINEL_9344";
      const secondRun = await run(script(undefined, { resume: true }), {
        parsed: parsed({
          _acpResumeOwner: owner,
          context: {
            messages: [
              { role: "user", content: "FIRST_TURN_CONTENT" },
              { role: "assistant", content: [{ type: "text", text: "hello" }] },
              { role: "user", content: followUp },
            ],
          },
        }),
      });
      expect(terminal(secondRun)).toEqual([{ type: "done" }]);
      const sentPrompts = firstRun.sent.filter(frame => frame.method === "session/prompt");
      expect(sentPrompts).toHaveLength(2);
      const resumedPrompt = (sentPrompts[1]!.params.prompt as Array<{ text?: string }>).map(block => block.text ?? "").join("");
      expect(resumedPrompt).toContain(followUp);
      expect(resumedPrompt).not.toContain("FIRST_TURN_CONTENT");

      const lines = getDebugLogEntries().filter(e => e.line.startsWith("[ocx:agy-acp:"));
      const deliveries = lines.filter(e => e.line.includes(":prompt-delivery]"));
      expect(deliveries).toHaveLength(1);
      const delivery = JSON.parse(deliveries[0]!.line.split("] ")[1]!);
      expect(delivery).toEqual({
        mode: "resume-delta",
        ingressBytes: expect.any(Number),
        promptBytes: expect.any(Number),
        budgetBytes: MAX_ACP_PROMPT_BYTES,
        blocksTotal: 1,
        blocksKept: 1,
        blocksDropped: 0,
        blocksClipped: 0,
        latestUserPreserved: true,
        latestUserClipped: false,
        images: 0,
      });
      expect(delivery.ingressBytes).toBeGreaterThan(0);
      expect(delivery.promptBytes).toBe(delivery.ingressBytes);
      expect(delivery.promptBytes).toBeLessThanOrEqual(MAX_ACP_PROMPT_BYTES);
      expect(lines.some(e => e.line.includes(":prompt-budget]"))).toBe(false);
      expect(JSON.stringify(lines)).not.toContain(followUp);
      expect(JSON.stringify(lines)).not.toContain("FIRST_TURN_CONTENT");
    } finally {
      clearDebugSettings();
      resetDebugLogBufferForTests();
    }
  });
});
