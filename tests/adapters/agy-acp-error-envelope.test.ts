import { resolveAcpPromptBudgetBytes } from "../../src/adapters/acp-core/budget";
import { describe, expect, test } from "bun:test";
import { run, script, terminal } from "../fixtures/agy-acp/harness";

const envelope = "INVALID_ARGUMENT (code 400): * GenerateContentRequest.tools[0].parameters: missing field.";
async function turn(text: string, activity?: "thinking" | "tool") {
  return run(script((frame, api) => {
    if (frame.method !== "session/prompt") return;
    if (activity === "thinking") api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "think" } });
    if (activity === "tool") api.notify({ sessionUpdate: "tool_call", toolCallId: "t", title: "read" });
    for (const part of [text.slice(0, 12), text.slice(12)]) api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
    api.reply(frame.id, { stopReason: "end_turn" });
    return true;
  }));
}
const textOf = (events: Awaited<ReturnType<typeof turn>>["events"]) => events.filter(e => e.type === "text_delta").map(e => e.type === "text_delta" ? e.text : "").join("");
describe("upstream invalid argument envelope", () => {
  for (const text of [envelope, `\n⚠ ${envelope}\n`, `${envelope}\n* GenerateContentRequest.other: missing field.`]) test("maps a whole error envelope", async () => {
    const result = await turn(text);
    expect(terminal(result)).toEqual([{ type: "error", status: 400, errorType: "invalid_request_error", code: "agy_acp_upstream_invalid_argument", message: "Antigravity CLI (ACP) reported an invalid upstream request." }]);
    expect(textOf(result.events)).toBe("");
  });
  for (const [text, activity] of [[`The API returned ${envelope}`, undefined], [`${envelope}\nmore prose`, undefined], [envelope, "thinking"], [envelope, "tool"], [`${envelope}${"x".repeat(8192)}`, undefined], [`\`\`\`\n${envelope}\n\`\`\``, undefined]] as const) test("preserves non-envelope output", async () => {
    const result = await turn(text, activity);
    expect(textOf(result.events)).toBe(text);
    expect(terminal(result)[0]?.type).toBe("done");
  });
});

test("diagnostics report only fixed codes and bounded prompt facts across clipped and fresh turns", async () => {
  const { setDebugSettings, clearDebugSettings } = await import("../../src/lib/debug-settings");
  const { getDebugLogEntries, resetDebugLogBufferForTests } = await import("../../src/lib/debug-log-buffer");
  const { parsed } = await import("../fixtures/agy-acp/harness");
  setDebugSettings({ debug: true });
  resetDebugLogBufferForTests();
  try {
    await turn(envelope);
    const request = parsed();
    request.context.messages = [{ role: "user", content: "SECRET".repeat(Math.ceil(resolveAcpPromptBudgetBytes({}, request.modelId) / 6)) }, { role: "assistant", content: [{ type: "text", text: "history" }] }, { role: "user", content: "latest" }];
    await run(script(), { parsed: request });
    const lines = getDebugLogEntries().filter(e => e.line.startsWith("[ocx:agy-acp:"));
    const failure = lines.find(e => e.line.includes(":failure]"));
    expect(JSON.parse(failure!.line.split("] ")[1]!)).toEqual({ code: "agy_acp_upstream_invalid_argument" });
    const budget = lines.find(e => e.line.includes(":prompt-budget]"));
    const data = JSON.parse(budget!.line.split("] ")[1]!);
    expect(data.ingressBytes).toBeGreaterThan(data.promptBytes);
    expect(data.blocksClipped + data.blocksDropped).toBeGreaterThan(0);
    expect(data.latestUserPreserved).toBe(true);
    expect(Object.values(data).every(v => typeof v === "number" || typeof v === "boolean")).toBe(true);
    const deliveries = lines.filter(e => e.line.includes(":prompt-delivery]"));
    expect(deliveries).toHaveLength(2);
    const clippedDelivery = JSON.parse(deliveries[1]!.line.split("] ")[1]!);
    expect(clippedDelivery).toEqual({
      mode: "full-replay",
      ingressBytes: data.ingressBytes,
      promptBytes: data.promptBytes,
      budgetBytes: data.budgetBytes,
      blocksTotal: data.blocksTotal,
      blocksKept: data.blocksKept,
      blocksDropped: data.blocksDropped,
      blocksClipped: data.blocksClipped,
      latestUserPreserved: data.latestUserPreserved,
      latestUserClipped: data.latestUserClipped,
      images: data.images,
    });
    expect(clippedDelivery.blocksDropped + clippedDelivery.blocksClipped).toBeGreaterThan(0);
    expect(clippedDelivery.ingressBytes).toBeGreaterThan(clippedDelivery.promptBytes);
    expect(JSON.stringify(lines)).not.toContain("SECRET");
    resetDebugLogBufferForTests();
    await run(script());
    const freshLines = getDebugLogEntries().filter(e => e.line.startsWith("[ocx:agy-acp:"));
    expect(freshLines.some(e => e.line.includes(":prompt-budget]"))).toBe(false);
    const freshDeliveries = freshLines.filter(e => e.line.includes(":prompt-delivery]"));
    expect(freshDeliveries).toHaveLength(1);
    const fresh = JSON.parse(freshDeliveries[0]!.line.split("] ")[1]!);
    expect(fresh).toEqual({
      mode: "full-replay",
      ingressBytes: expect.any(Number),
      promptBytes: expect.any(Number),
      budgetBytes: expect.any(Number),
      blocksTotal: expect.any(Number),
      blocksKept: expect.any(Number),
      blocksDropped: 0,
      blocksClipped: 0,
      latestUserPreserved: true,
      latestUserClipped: false,
      images: 0,
    });
    expect(fresh.promptBytes).toBe(fresh.ingressBytes);
    expect(fresh.promptBytes).toBeGreaterThan(0);
    expect(fresh.promptBytes).toBeLessThanOrEqual(fresh.budgetBytes);
  } finally { clearDebugSettings(); resetDebugLogBufferForTests(); }
});

test("provider debug off emits no prompt diagnostics", async () => {
  const { setDebugSettings, clearDebugSettings } = await import("../../src/lib/debug-settings");
  const { getDebugLogEntries, resetDebugLogBufferForTests } = await import("../../src/lib/debug-log-buffer");
  const { parsed } = await import("../fixtures/agy-acp/harness");
  setDebugSettings({ debug: false });
  resetDebugLogBufferForTests();
  try {
    const request = parsed();
    request.context.messages = [{ role: "user", content: "OFF_SECRET".repeat(40000) }, { role: "user", content: "latest" }];
    await run(script(), { parsed: request });
    expect(getDebugLogEntries().filter(e => e.line.startsWith("[ocx:agy-acp:"))).toEqual([]);
  } finally { clearDebugSettings(); resetDebugLogBufferForTests(); }
});

test("policy failures also emit only their fixed reason code", async () => {
  const { setDebugSettings, clearDebugSettings } = await import("../../src/lib/debug-settings");
  const { getDebugLogEntries, resetDebugLogBufferForTests } = await import("../../src/lib/debug-log-buffer");
  setDebugSettings({ debug: true });
  resetDebugLogBufferForTests();
  try {
    const result = await run(script(), { local: false, provider: { restrictToLocalInteractive: true } });
    const code = (terminal(result)[0] as { code: string }).code;
    const entry = getDebugLogEntries().find(e => e.line.includes(":failure]"));
    expect(JSON.parse(entry!.line.split("] ")[1]!)).toEqual({ code });
  } finally { clearDebugSettings(); resetDebugLogBufferForTests(); }
});
test("the envelope check stays linear on adversarial bullet text", async () => {
  const { AcpInvalidArgumentGate } = await import("../../src/adapters/agy-acp/error-envelope");
  for (const tail of ["\n*", "\n* ok"]) {
    const released: string[] = [];
    const gate = new AcpInvalidArgumentGate(text => { released.push(text); return true; });
    const text = "INVALID_ARGUMENT (code 400): " + "* a ".repeat(1500) + tail;
    gate.pushText(text);
    const started = performance.now();
    const matched = gate.finish();
    expect(performance.now() - started).toBeLessThan(100);
    expect(matched).toBe(tail === "\n* ok");
    expect(released.join("")).toBe(matched ? "" : text);
  }
});
