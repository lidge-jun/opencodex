/**
 * Stateless Responses wire repair for orphaned tool CALLS.
 *
 * DeepSeek's official Responses route is stateless and strict: a `function_call`,
 * `local_shell_call`, `shell_call`, or `custom_tool_call` item with no matching output item in the same
 * body 400s with "No tool output found for tool call <call_id>". A Codex thread can reach
 * that state when an interrupted tool turn records the call but not its late-arriving
 * result. ocx already repaired orphaned OUTPUTS (output without call); these tests pin the
 * mirrored repair: synthesize an honest placeholder output right after the orphaned call.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { repairOrphanedInputItems } from "../../src/adapters/openai-responses/tool-output-recovery";
import { providerConfigSeed } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { handleResponses } from "../../src/server/responses/core";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const MODEL = "deepseek-v4-flash";
const PLACEHOLDER = JSON.stringify({ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: " " }] });
let releaseSpendHome: (() => void) | undefined;

function deepseekProvider(): ReturnType<typeof providerConfigSeed> & { apiKey: string } {
  return { ...providerConfigSeed(getProviderRegistryEntry("deepseek")!), apiKey: "sk-test" };
}

describe("stateless Responses wire repairs orphaned tool calls", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    // Release the lease before later teardown can replace the preload sandbox home.
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    globalThis.fetch = originalFetch;
  });

  async function drive(input: unknown[]): Promise<{ url: string; body: Record<string, unknown> }> {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (inputUrl: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(inputUrl),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return Response.json({ id: "resp_deepseek", object: "response", status: "completed", output: [] });
    }) as typeof fetch;
    const config = { providers: { deepseek: deepseekProvider() } } as unknown as OcxConfig;
    // Direct dispatch needs the writer lease that prevents spend-ledger ownership failures.
    releaseSpendHome = acquireOwnedSpendHome();
    await handleResponses(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, input, stream: true }),
      }),
      config,
      { model: "", provider: "" },
    );
    const sent = requests[0] ?? { url: "", body: {} };
    // A bare call turn also gains the fixed plaintext reasoning placeholder on this strict wire
    // (#7298, covered in deepseek-bare-tool-call-replay.test.ts). These cases pin call/output
    // repair, so read the input without that one item; real reasoning items are kept.
    if (Array.isArray(sent.body.input)) {
      sent.body.input = (sent.body.input as unknown[]).filter(item => JSON.stringify(item) !== PLACEHOLDER);
    }
    return sent;
  }

  test("synthesizes a function_call_output after a dangling function_call", async () => {
    const { url, body } = await drive([
      { type: "function_call", id: "fc_1", call_id: "call_dangling_fn", name: "write_stdin", arguments: "{}" },
    ]);
    expect(url).toBe("https://api.deepseek.com/responses");
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({ type: "function_call", call_id: "call_dangling_fn", name: "write_stdin" });
    expect(input[1]).toMatchObject({ type: "function_call_output", call_id: "call_dangling_fn" });
    expect(String((input[1] as { output: unknown }).output)).toContain("no tool result was recorded");
    expect(input).toHaveLength(2);
  });

  test("synthesizes a function_call_output after a dangling local_shell_call", async () => {
    const { body } = await drive([
      { type: "local_shell_call", id: "sh_1", call_id: "call_dangling_sh", status: "completed", action: { type: "exec", command: ["echo", "ok"] } },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({ type: "local_shell_call", call_id: "call_dangling_sh" });
    expect(input[1]).toMatchObject({ type: "function_call_output", call_id: "call_dangling_sh" });
    expect(String((input[1] as { output: unknown }).output)).toContain("no tool result was recorded");
  });

  test("synthesizes a function_call_output after a dangling shell_call", async () => {
    const { body } = await drive([
      { type: "shell_call", call_id: "hosted-shell", action: { commands: ["pwd"] } },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({ type: "shell_call", call_id: "hosted-shell" });
    expect(input[1]).toMatchObject({ type: "function_call_output", call_id: "hosted-shell" });
    expect(String((input[1] as { output: unknown }).output)).toContain("no tool result was recorded");
    expect(input).toHaveLength(2);
  });

  test("keeps a shell_call_output instead of synthesizing a second result", async () => {
    const { body } = await drive([
      { type: "shell_call", call_id: "hosted-shell", action: { commands: ["pwd"] } },
      { type: "shell_call_output", call_id: "hosted-shell", output: "ok" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input.map(item => item.type)).toEqual(["shell_call", "shell_call_output"]);
    expect(input[1]).toMatchObject({ call_id: "hosted-shell", output: "ok" });
  });

  test("keeps a local_shell_call_output instead of synthesizing a second result", async () => {
    const { body } = await drive([
      { type: "local_shell_call", call_id: "call_sh", status: "completed", action: { type: "exec", command: ["pwd"] } },
      { type: "local_shell_call_output", call_id: "call_sh", output: "ok" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input.map(item => item.type)).toEqual(["local_shell_call", "local_shell_call_output"]);
    expect(input[1]).toMatchObject({ call_id: "call_sh", output: "ok" });
  });

  test("lowers an orphaned shell_call_output to a labeled user message with its text", async () => {
    const { body } = await drive([
      { type: "shell_call_output", call_id: "gone-shell", output: [
        { stdout: "listing", stderr: "", outcome: { type: "exit", exit_code: 0 } },
      ] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input.some(item => item.type === "shell_call_output")).toBe(false);
    expect(input[0]).toMatchObject({ type: "message", role: "user" });
    expect(JSON.stringify(input[0])).toContain("[tool output for gone-shell]\\nlisting\\n[exit 0]");
  });

  test("an orphan local_shell_call_output does not block another pair", async () => {
    const { body } = await drive([
      { type: "function_call", id: "fc_a", call_id: "call_a", name: "exec_command", arguments: "{}" },
      { type: "local_shell_call_output", call_id: "gone-local", output: "{\"ok\":true}" },
      { type: "message", role: "developer", content: [{ type: "input_text", text: "hook" }] },
      { type: "function_call_output", call_id: "call_a", output: "ok" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input.map(item => item.type === "message" ? item.type : item.type + ":" + item.call_id)).toEqual([
      "function_call:call_a",
      "function_call_output:call_a",
      "message",
      "message",
    ]);
    expect(JSON.stringify(input)).toContain("[tool output for gone-local]\\n{\\\"ok\\\":true}");
    expect(input.some(item => item.type === "local_shell_call_output")).toBe(false);
  });

  test("a dangling shell placeholder does not block function-call adjacency", async () => {
    const { body } = await drive([
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "thinking" }] },
      { type: "function_call", id: "fc_a", call_id: "call_a", name: "exec_command", arguments: "{}" },
      { type: "shell_call", call_id: "hosted-shell", action: { commands: ["pwd"] } },
      { type: "message", role: "developer", content: [{ type: "input_text", text: "hook" }] },
      { type: "function_call_output", call_id: "call_a", output: "ok" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input.map(item => item.type === "message" || item.type === "reasoning" ? item.type : `${item.type}:${item.call_id}`)).toEqual([
      "reasoning",
      "function_call:call_a",
      "function_call_output:call_a",
      "shell_call:hosted-shell",
      "function_call_output:hosted-shell",
      "message",
    ]);
  });

  test("keeps a hosted shell output in call order inside a repaired batch", () => {
    const repaired = repairOrphanedInputItems({
      input: [
        { type: "function_call", call_id: "call_f", name: "exec_command", arguments: "{}" },
        { type: "shell_call", call_id: "hosted-shell", action: { commands: ["pwd"] } },
        { type: "function_call", call_id: "call_g", name: "exec_command", arguments: "{}" },
        { type: "shell_call_output", call_id: "hosted-shell", output: "pwd-out" },
        { type: "function_call_output", call_id: "call_g", output: "G" },
      ],
    }, false, true, true) as { input: Array<Record<string, unknown>> };
    expect(repaired.input.map(item => `${item.type}:${item.call_id}`)).toEqual([
      "function_call:call_f",
      "shell_call:hosted-shell",
      "function_call:call_g",
      "function_call_output:call_f",
      "shell_call_output:hosted-shell",
      "function_call_output:call_g",
    ]);
    expect(repaired.input[4]).toMatchObject({ output: "pwd-out" });
    expect(String(repaired.input[3]?.output)).toContain("no tool result was recorded");
  });

  test("keeps recorded results with their typed owners when two call types share an ID", () => {
    const hostedResult = { type: "shell_call_output", call_id: "shared", output: ["hosted-history"] };
    const functionResult = { type: "function_call_output", call_id: "shared", output: "function-history" };
    const repaired = repairOrphanedInputItems({
      input: [
        { type: "function_call", call_id: "shared", name: "inert_fixture", arguments: "{}" },
        { type: "shell_call", call_id: "shared" },
        { type: "custom_tool_call", call_id: "unrecorded", name: "inert_fixture", input: "" },
        hostedResult,
        functionResult,
      ],
    }, false, true, true) as { input: Array<Record<string, unknown>> };
    expect(repaired.input[3]).toEqual(functionResult);
    expect(repaired.input[4]).toEqual(hostedResult);
    expect(String(repaired.input[5]?.output)).toContain("execution status unknown");
  });

  test("does not infer typed ownership across a user turn", () => {
    const first = { type: "function_call_output", call_id: "shared", output: "first recorded result" };
    const second = { type: "shell_call_output", call_id: "shared", output: ["second recorded result"] };
    const turn = { type: "message", role: "user", content: [{ type: "input_text", text: "next turn" }] };
    const repaired = repairOrphanedInputItems({
      input: [
        { type: "shell_call", call_id: "shared" },
        { type: "custom_tool_call", call_id: "unrecorded", name: "inert_fixture", input: "" },
        first,
        turn,
        { type: "function_call", call_id: "shared", name: "inert_fixture", arguments: "{}" },
        second,
      ],
    }, false, true, true) as { input: Array<Record<string, unknown>> };
    expect(repaired.input[2]).toEqual(first);
    expect(String(repaired.input[3]?.output)).toContain("execution status unknown");
    expect(repaired.input.indexOf(turn)).toBeLessThan(repaired.input.indexOf(second));
  });

  test("synthesizes a custom_tool_call_output after a dangling custom_tool_call", async () => {
    const { body } = await drive([
      { type: "custom_tool_call", id: "ctc_1", call_id: "call_dangling_ct", name: "custom_probe", input: "{}" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({ type: "custom_tool_call", call_id: "call_dangling_ct" });
    expect(input[1]).toMatchObject({ type: "custom_tool_call_output", call_id: "call_dangling_ct" });
    expect(String((input[1] as { output: unknown }).output)).toContain("no tool result was recorded");
  });

  test("keeps a parallel call batch together before synthesizing a missing output", async () => {
    const { body } = await drive([
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "thinking" }] },
      { type: "function_call", id: "fc_a", call_id: "call_a", name: "exec_command", arguments: "{}" },
      { type: "function_call", id: "fc_b", call_id: "call_b", name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: "call_b", output: "ok" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(5);
    expect(input[0]).toMatchObject({ type: "reasoning" });
    expect(input[1]).toMatchObject({ type: "function_call", call_id: "call_a" });
    expect(input[2]).toMatchObject({ type: "function_call", call_id: "call_b" });
    expect(input[3]).toMatchObject({ type: "function_call_output", call_id: "call_a" });
    expect(String((input[3] as { output: unknown }).output)).toContain("no tool result was recorded");
    expect(input[4]).toMatchObject({ type: "function_call_output", call_id: "call_b", output: "ok" });
  });

  test("synthesizes missing outputs after the whole parallel batch", async () => {
    const { body } = await drive([
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "thinking" }] },
      { type: "function_call", id: "fc_a", call_id: "call_a", name: "exec_command", arguments: "{}" },
      { type: "function_call", id: "fc_b", call_id: "call_b", name: "exec_command", arguments: "{}" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(5);
    expect(input[1]).toMatchObject({ type: "function_call", call_id: "call_a" });
    expect(input[2]).toMatchObject({ type: "function_call", call_id: "call_b" });
    expect(input[3]).toMatchObject({ type: "function_call_output", call_id: "call_a" });
    expect(input[4]).toMatchObject({ type: "function_call_output", call_id: "call_b" });
  });

  test("emits a synthetic output in call order after an earlier real output", async () => {
    const { body } = await drive([
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "thinking" }] },
      { type: "function_call", id: "fc_a", call_id: "call_a", name: "exec_command", arguments: "{}" },
      { type: "function_call", id: "fc_b", call_id: "call_b", name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: "call_a", output: "A" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(5);
    expect(input[1]).toMatchObject({ type: "function_call", call_id: "call_a" });
    expect(input[2]).toMatchObject({ type: "function_call", call_id: "call_b" });
    expect(input[3]).toMatchObject({ type: "function_call_output", call_id: "call_a", output: "A" });
    expect(input[4]).toMatchObject({ type: "function_call_output", call_id: "call_b" });
    expect(String((input[4] as { output: unknown }).output)).toContain("no tool result was recorded");
  });

  test("repairs many separated dangling calls without recursive reprocessing", async () => {
    const callCount = 20_000;
    const requestInput = Array.from({ length: callCount }, (_, index) => [
      { type: "function_call", id: `fc_${index}`, call_id: `call_${index}`, name: "exec_command", arguments: "{}" },
      { type: "message", role: "user", content: [{ type: "input_text", text: `separator ${index}` }] },
    ]).flat();

    const { body } = await drive(requestInput);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(callCount * 3);
    expect(input[0]).toMatchObject({ type: "function_call", call_id: "call_0" });
    expect(input[1]).toMatchObject({ type: "function_call_output", call_id: "call_0" });
    expect(input.at(-3)).toMatchObject({ type: "function_call", call_id: `call_${callCount - 1}` });
    expect(input.at(-2)).toMatchObject({ type: "function_call_output", call_id: `call_${callCount - 1}` });
    expect(input.at(-1)).toMatchObject({ type: "message" });
  });

  test("consumes repeated output-key indexes once without dropping repaired items", async () => {
    const callCount = 2_000;
    const requestInput = Array.from({ length: callCount }, (_, index) => [
      { type: "function_call", id: `fc_repeat_${index}`, call_id: "call_repeat", name: "exec_command", arguments: "{}" },
      { type: "message", role: "user", content: [{ type: "input_text", text: `separator ${index}` }] },
    ]).flat();

    const { body } = await drive(requestInput);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(callCount * 3);
    expect(input.filter(item => item.type === "function_call")).toHaveLength(callCount);
    expect(input.filter(item => item.type === "function_call_output")).toHaveLength(callCount);
    expect(input.filter(item => item.type === "message")).toHaveLength(callCount);
    for (let index = 0; index < callCount; index += 1) {
      expect(input.slice(index * 3, index * 3 + 3)).toMatchObject([
        { type: "function_call", call_id: "call_repeat" },
        { type: "function_call_output", call_id: "call_repeat" },
        { type: "message", content: [{ type: "input_text", text: `separator ${index}` }] },
      ]);
    }
  });

  test("leaves intact call/output pairs untouched", async () => {
    const { body } = await drive([
      { type: "function_call", id: "fc_ok", call_id: "call_ok", name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: "call_ok", output: "ok" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(2);
    expect(input[0]).toMatchObject({ type: "function_call", call_id: "call_ok" });
    expect(input[1]).toMatchObject({ type: "function_call_output", call_id: "call_ok", output: "ok" });
    expect(JSON.stringify(body)).not.toContain("no tool result was recorded");
  });

  test("keeps converting orphan outputs to user messages (regression)", async () => {
    const { body } = await drive([
      { type: "function_call_output", call_id: "call_unknown", output: "orphan result" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({ type: "message", role: "user" });
    expect(JSON.stringify(input[0])).toContain("orphan result");
  });

  test("annotates an empty orphan output before repairing it into a user message (regression)", async () => {
    const { body } = await drive([
      { type: "function_call_output", call_id: "call_unknown", output: "" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({ type: "message", role: "user" });
    expect(JSON.stringify(input[0])).toContain("[ocx] empty tool output");
  });

  test("never claims a tool ran when an orphan output is null (regression)", async () => {
    const { body } = await drive([
      { type: "function_call_output", call_id: "call_unknown", output: null },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({ type: "message", role: "user" });
    expect(JSON.stringify(input[0])).not.toContain("[ocx] empty tool output");
    expect(JSON.stringify(input[0])).not.toContain("no tool result was recorded");
  });

  test("leaves a paired null output untouched when annotation is enabled (regression)", async () => {
    const { body } = await drive([
      { type: "function_call", id: "fc_1", call_id: "call_null", name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: "call_null", output: null },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[1]).toMatchObject({ type: "function_call_output", call_id: "call_null", output: null });
    expect(JSON.stringify(body)).not.toContain("[ocx] empty tool output");
  });

  test("preserves synthetic missing-result placeholders when annotation is enabled (regression)", async () => {
    const { body } = await drive([
      { type: "function_call", id: "fc_dangling", call_id: "call_dangling", name: "exec_command", arguments: "{}" },
    ]);
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[1]).toMatchObject({ type: "function_call_output", call_id: "call_dangling" });
    expect(String((input[1] as { output: unknown }).output)).toContain("no tool result was recorded");
    expect(JSON.stringify(input[1])).not.toContain("[ocx] empty tool output");
  });
});
