/** Opt-in native OpenCode acceptance; verified with OpenCode 2.4.3 and Bun 1.4.4.
 * Uses real OCX/WebSocket timers and a synthetic upstream model. */
import { describe, expect, test } from "bun:test";
import { resolveOptInBin } from "../helpers/client-export-live-wire";
import { runInterruptedStreamCase, type StreamRunReport } from "../helpers/opencode-interrupted-stream";
import type { StreamScenario } from "../helpers/committed-stream-upstream";

const bin = resolveOptInBin(process.env.OCX_TEST_OPENCODE_BIN);

function clientEvents(report: StreamRunReport): any[] {
  return report.result.stdout.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
}

async function run(scenario: StreamScenario): Promise<StreamRunReport> {
  const { processResult, report } = await runInterruptedStreamCase(bin!, scenario);
  expect(processResult.timedOut).toBe(false);
  expect(processResult.code, processResult.stderr).toBe(0);
  expect(report).toBeDefined();
  expect(report!.failure).toBeUndefined();
  expect(report!.fixtureErrors).toEqual([]);
  expect(report!.httpRequests.filter(request => request.inference)).toEqual([]);
  expect(report!.result.timedOut).toBe(false);
  return report!;
}

function expectRecovery(report: StreamRunReport, requestCount: number) {
  expect(report.result.code, report.result.stderr).toBe(0);
  expect(report.requests).toHaveLength(requestCount);
  const retried = report.requests.at(-2)!;
  const final = report.requests.at(-1)!;
  expect(final.hash).toBe(retried.hash);
  expect(final.connection).not.toBe(retried.connection);
  const closed = report.timeline.find(event => event.event === "socket-close" && event.connection === retried.connection)!;
  const next = report.timeline.find(event => event.event === "response-create" && event.connection === final.connection)!;
  expect(closed.ms).toBeLessThan(next.ms);
  const events = clientEvents(report);
  const retry = events.filter(event => event.type === "retry");
  expect(retry).toHaveLength(1);
  expect(retry[0].attempt).toBe(2);
  expect(retry[0].error.message).toContain("codex websocket stopped answering after the response started");
  expect(retry[0].error.message).toContain("pongs=1");
  expect(Number(/elapsed=(\d+)ms/.exec(retry[0].error.message)?.[1])).toBeGreaterThanOrEqual(30_000);
  expect(events.filter(event => event.type === "text").at(-1)?.part.text).toBe("OCX_FULL_PATH_OK");
  expect(events.filter(event => event.type === "step_finish").at(-1)?.part.reason).toBe("stop");
}

describe.skipIf(!bin)("OpenCode committed-stream recovery (opt-in: OCX_TEST_OPENCODE_BIN)", () => {
  test("partial text retries the same main request as a separate assistant message", async () => {
    const report = await run("partial-text");
    expectRecovery(report, 2);
    const text = clientEvents(report).filter(event => event.type === "text");
    expect(text.map(event => event.part.text)).toEqual(["PARTIAL_TEXT", "OCX_FULL_PATH_OK"]);
    expect(text[0].part.messageID).not.toBe(text[1].part.messageID);
    expect(report.markerExecutions).toBe(0);
  }, 240_000);

  test("partial tool arguments never execute before retry", async () => {
    const report = await run("partial-tool");
    expectRecovery(report, 2);
    expect(report.advertisedTools).toHaveLength(1);
    expect(report.markerContent).toBe("");
    expect(report.markerExecutions).toBe(0);
    const tool = clientEvents(report).filter(event => event.type === "tool_use");
    expect(tool).toHaveLength(1);
    expect(tool[0].part.state.status).toBe("error");
    expect(tool[0].part.state.metadata.providerResult.executed).toBe(false);
  }, 240_000);

  test("completed tool executes once when the following response retries", async () => {
    const report = await run("completed-tool");
    expectRecovery(report, 3);
    expect(report.advertisedTools).toHaveLength(1);
    expect(report.requests[1]!.toolOutputs).toBe(1);
    expect(report.requests[2]!.toolOutputs).toBe(1);
    expect(report.markerContent).toBe("OCX_TOOL_EXECUTED\n");
    expect(report.markerExecutions).toBe(1);
  }, 240_000);

  test("client cancellation closes upstream without retry or another send", async () => {
    const report = await run("cancel");
    expect(report.createsAtCancel).toBe(1);
    expect(report.createsAfterCancel).toBe(1);
    expect(report.requests).toHaveLength(1);
    expect(report.socketsAfterClient).toBe(0);
    expect(clientEvents(report).filter(event => event.type === "retry")).toHaveLength(0);
    expect(report.markerExecutions).toBe(0);
    const cancel = report.timeline.find(event => event.event === "client-cancel")!;
    const close = report.timeline.find(event => event.event === "socket-close")!;
    const cleanup = report.timeline.find(event => event.event === "cleanup-start")!;
    expect(close.ms).toBeGreaterThanOrEqual(cancel.ms);
    expect(close.ms).toBeLessThan(cleanup.ms);
  }, 240_000);

  test("streaming data keeps the response alive when later pongs stop", async () => {
    const report = await run("active-text");
    expect(report.result.code, report.result.stderr).toBe(0);
    expect(report.requests).toHaveLength(1);
    expect(clientEvents(report).filter(event => event.type === "retry")).toHaveLength(0);
    expect(clientEvents(report).filter(event => event.type === "text").at(-1)?.part.text).toBe(".".repeat(55) + "OCX_FULL_PATH_OK");
    const pings = report.timeline.filter(event => event.event === "ping");
    expect(pings.filter(event => event.answered)).toHaveLength(1);
    expect(pings.filter(event => !event.answered).length).toBeGreaterThanOrEqual(3);
    const first = report.timeline.find(event => event.event === "response-create")!;
    const completed = report.timeline.find(event => event.event === "response-completed")!;
    expect(completed.ms - first.ms).toBeGreaterThanOrEqual(55_000);
    expect(report.markerExecutions).toBe(0);
  }, 240_000);
});
