import { expect, test } from "bun:test";
import { agyLiveTimeout, toolContinuation } from "../../src/adapters/agy-acp/tool-wait";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { parsed, run, script, terminal } from "../fixtures/agy-acp/harness";
import { useAgyDefaultHome } from "../helpers/agy-default-home";

useAgyDefaultHome();

test("AGY tool wait uses the 150 second park bound without changing end-turn retention", () => {
  expect(agyLiveTimeout(true, "")).toBe(150_000);
  expect(agyLiveTimeout(true, "42")).toBe(42);
  expect(agyLiveTimeout(false, "42")).toBe(900_000);
  for (const bad of ["0", "-1", "0.5", "150001", "1e2", "90071992547409930"]) {
    expect(agyLiveTimeout(true, bad)).toBe(150_000);
  }
});

test("AGY parallel tool claims require the complete original batch and identical duplicates", () => {
  const req = parsed();
  const call = (id: string) => ({ type: "toolCall", id, name: "read_fixture", arguments: {} });
  const result = (id: string) => ({ role: "toolResult", toolCallId: id, content: id, isError: false });
  const prior = [...req.context.messages, { role: "assistant", content: [call("a"), call("b")] }];
  const claim = (...messages: unknown[]) => toolContinuation({ ...req, context: { ...req.context, messages: messages as never } }, ["a", "b"]);
  expect(claim(...prior, result("a"))).toBeUndefined();
  expect(claim(...prior, result("a"), result("b"), { ...result("a"), content: "different" })).toBeUndefined();
  expect<unknown>(claim(...prior, result("a"), result("b"), result("a"))?.context.messages).toEqual([...prior, result("a"), result("b")]);
  expect(claim(...prior, result("a"), result("c"))).toBeUndefined();
});

test("AGY retries a pre-output transient through the send budget and stops on output", async () => {
  for (const visible of [false, true]) {
    const sends: unknown[] = [];
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      if (visible) api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "visible" } });
      api.error(frame.id, -32603, "HTTP/2 GOAWAY received");
      return true;
    }), { sendAccounting: { sendBudget: createRequestExecutionBudget(), onPhysicalSend: event => sends.push(event) } });
    expect(sends.length).toBe(visible ? 1 : 3);
    expect(terminal(result)).toMatchObject([{ code: "agy_acp_protocol" }]);
  }
});
