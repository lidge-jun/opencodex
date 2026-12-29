import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { startUpstreamServer } from "./server";
import type {
  ControlInspectResponse,
  ControlReleaseResponse,
  ControlResetResponse,
  GateName,
  ReadyPayload,
  ScenarioId,
} from "./types";

interface ParsedSseEvent {
  event: string | null;
  data: string;
  json: Record<string, unknown> | null;
}

function parseSseText(raw: string): { events: ParsedSseEvent[]; trailing: string } {
  // Normalize CRLF and lone CR per WHATWG SSE line-ending rules.
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = normalized.split("\n\n");
  const trailing = blocks.pop() ?? "";
  const events: ParsedSseEvent[] = [];

  for (const block of blocks) {
    if (!block) continue;
    let eventName: string | null = null;
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") eventName = value;
      if (field === "data") dataLines.push(value);
    }
    if (dataLines.length === 0) continue;
    const data = dataLines.join("\n");
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      json = null;
    }
    events.push({ event: eventName, data, json });
  }

  return { events, trailing };
}

async function waitForReadyLine(
  child: ChildProcessByStdio<null, Readable, Readable>,
  timeoutMs = 5000,
): Promise<ReadyPayload> {
  return await new Promise<ReadyPayload>((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`timed out waiting for READY line; stdout=${JSON.stringify(stdoutBuf)} stderr=${JSON.stringify(stderrBuf)}`));
    }, timeoutMs);

    const onStdout = (chunk: Buffer) => {
      if (settled) return;
      stdoutBuf += chunk.toString("utf8");
      const newline = stdoutBuf.indexOf("\n");
      if (newline === -1) return;
      const firstLine = stdoutBuf.slice(0, newline);
      settled = true;
      clearTimeout(timer);
      child.stdout.off("data", onStdout);
      if (!firstLine.startsWith("READY ")) {
        reject(new Error(`unexpected first stdout line: ${JSON.stringify(firstLine)}`));
        return;
      }
      try {
        const parsed = JSON.parse(firstLine.slice("READY ".length)) as ReadyPayload;
        resolve(parsed);
      } catch (err) {
        reject(new Error(`invalid READY JSON: ${firstLine} (${String(err)})`));
      }
    };

    const onStderr = (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`server exited before READY (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`));
    };

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.once("exit", onExit);
  });
}

async function controlReset(baseUrl: string, scenario: ScenarioId): Promise<ControlResetResponse> {
  const res = await fetch(`${baseUrl}/control/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scenario }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as ControlResetResponse;
  assert.deepEqual(body, { ok: true, scenario });
  return body;
}

async function controlInspect(baseUrl: string): Promise<ControlInspectResponse> {
  const res = await fetch(`${baseUrl}/control/inspect`);
  assert.equal(res.status, 200);
  return (await res.json()) as ControlInspectResponse;
}

async function controlRelease(baseUrl: string, gate?: GateName): Promise<ControlReleaseResponse> {
  const res = await fetch(`${baseUrl}/control/release`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(gate ? { gate } : {}),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as ControlReleaseResponse;
}

async function verifyR01(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R01");

  const res = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r01", input: "hello" }),
  });
  assert.equal(res.status, 200);
  assert.ok(res.body, "R01 response body must be readable");

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let accumulated = "";

  // Read until first delta arrives BEFORE releasing r01_completion gate.
  while (!accumulated.includes("\"delta\":\"first\"")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "R01 stream ended before first delta");
    accumulated += decoder.decode(chunk.value, { stream: true });
  }

  assert.equal(accumulated.includes("response.completed"), false, "R01 must hold completion behind gate");

  const midInspect = await controlInspect(baseUrl);
  assert.equal(midInspect.scenario, "R01");
  assert.equal(midInspect.dispatches.length, 1);
  assert.deepEqual(midInspect.dispatchesByTarget, { p1: 1, p2: 0 });
  assert.equal(midInspect.gates.r01_completion!.waiting, true);
  assert.equal(midInspect.gates.r01_completion!.released, false);
  assert.equal(midInspect.dispatches[0]!.completed, false);

  const release = await controlRelease(baseUrl, "r01_completion");
  assert.deepEqual(release, { ok: true, released: true, wasWaiting: true });

  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    accumulated += decoder.decode(chunk.value, { stream: true });
  }
  accumulated += decoder.decode();

  const { events, trailing } = parseSseText(accumulated);
  assert.equal(trailing, "");
  const types = events.map((ev) => ev.json?.type);
  assert.deepEqual(types, [
    "response.created",
    "response.output_item.added",
    "response.content_part.added",
    "response.output_text.delta",
    "response.output_text.delta",
    "response.output_item.done",
    "response.completed",
  ]);
  const deltas = events
    .filter((ev) => ev.json?.type === "response.output_text.delta")
    .map((ev) => ev.json?.delta);
  assert.deepEqual(deltas, ["first", " second"]);

  const completed = events.at(-1)?.json?.response as { usage?: unknown };
  assert.deepEqual(completed.usage, { input_tokens: 10, output_tokens: 5, total_tokens: 15 });

  const finalInspect = await controlInspect(baseUrl);
  assert.equal(finalInspect.dispatches[0]!.completed, true);
  assert.equal(finalInspect.dispatches[0]!.aborted, false);
  assert.equal(finalInspect.dispatches[0]!.statusSent, 200);
  assert.equal(finalInspect.gates.r01_completion!.waiting, false);
  assert.equal(finalInspect.gates.r01_completion!.released, true);

  // Also verify R01 aborts cleanly if client disconnects while held at r01_completion gate.
  await controlReset(baseUrl, "R01");
  const abortController = new AbortController();
  const gatedRes = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r01-abort", input: "disconnect-while-gated" }),
    signal: abortController.signal,
  });
  assert.equal(gatedRes.status, 200);
  const gatedReader = gatedRes.body!.getReader();
  const gatedDecoder = new TextDecoder("utf-8", { fatal: true });
  let gatedText = "";
  while (!gatedText.includes("\"delta\":\"first\"")) {
    const chunk = await gatedReader.read();
    assert.equal(chunk.done, false);
    gatedText += gatedDecoder.decode(chunk.value, { stream: true });
  }
  abortController.abort();
  await gatedReader.cancel().catch(() => {});
  const deadline = Date.now() + 2000;
  let abortedInspect = await controlInspect(baseUrl);
  while ((!abortedInspect.dispatches[0]?.aborted || abortedInspect.gates.r01_completion!.waiting) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    abortedInspect = await controlInspect(baseUrl);
  }
  assert.equal(abortedInspect.dispatches[0]!.aborted, true);
  assert.equal(abortedInspect.dispatches[0]!.completed, false);
  assert.equal(abortedInspect.gates.r01_completion!.waiting, false);
}

async function verifyR02(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R02");

  const res = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r02", input: "utf8" }),
  });
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let chunkCount = 0;
  let raw = "";
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    chunkCount += 1;
    raw += decoder.decode(chunk.value, { stream: true });
  }
  raw += decoder.decode();

  assert.ok(chunkCount > 5, `R02 expected multiple fragmented chunks, got ${chunkCount}`);
  assert.ok(raw.includes("data:{\"type\":"), "R02 must include no-space data:{...} (#1170)");
  assert.ok(raw.includes("\r\n\r\n"), "R02 must include CRLF delimiters");
  assert.ok(raw.includes("\r\r"), "R02 must include lone CR delimiters");

  const { events, trailing } = parseSseText(raw);
  assert.equal(trailing, "");
  const text = events
    .filter((ev) => ev.json?.type === "response.output_text.delta")
    .map((ev) => String(ev.json?.delta ?? ""))
    .join("");
  assert.equal(text, "한글테스트𐐀🚀");

  const argDelta = events.find((ev) => ev.json?.type === "response.function_call_arguments.delta");
  assert.equal(argDelta?.json?.delta, "{\"text\":\"한글𐐀\"}");

  const completed = events.find((ev) => ev.json?.type === "response.completed")?.json?.response as {
    usage?: unknown;
  };
  assert.deepEqual(completed?.usage, { input_tokens: 12, output_tokens: 8, total_tokens: 20 });

  const inspect = await controlInspect(baseUrl);
  assert.equal(inspect.dispatches[0]!.completed, true);
  assert.equal(inspect.dispatches[0]!.aborted, false);

  // Regression: simulate a proxy TerminalBoundary closing the upstream connection immediately
  // upon observing `response.completed` across repeated runs; R02 must deterministically record
  // completed=true, aborted=false (no trailing delay race after emitting the terminal frame).
  for (let round = 0; round < 5; round += 1) {
    await controlReset(baseUrl, "R02");
    const controller = new AbortController();
    const fastRes = await fetch(`${baseUrl}/p1/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m-r02-fast", input: `round-${round}` }),
      signal: controller.signal,
    });
    assert.equal(fastRes.status, 200);
    const fastReader = fastRes.body!.getReader();
    const fastDecoder = new TextDecoder("utf-8", { fatal: true });
    let seen = "";
    let observedTerminal = false;
    while (true) {
      const chunk = await fastReader.read();
      if (chunk.done) break;
      seen += fastDecoder.decode(chunk.value, { stream: true });
      // The type alone can arrive before the rest of the JSON. Cancel as soon as the
      // complete terminal event is readable, without waiting for the HTTP end.
      if (seen.includes("response.completed") && parseSseText(seen).events.some(ev => ev.json?.type === "response.completed")) {
        observedTerminal = true;
        controller.abort();
        await fastReader.cancel().catch(() => {});
        break;
      }
    }
    assert.ok(observedTerminal, "R02 must deliver the complete terminal event before HTTP EOF");
    const fastInspect = await controlInspect(baseUrl);
    assert.equal(fastInspect.dispatches[0]!.completed, true, `R02 round ${round} must complete before terminal close`);
    assert.equal(fastInspect.dispatches[0]!.aborted, false, `R02 round ${round} must not record aborted on terminal close`);
  }
}

async function verifyR03(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R03");

  const res1 = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r03", input: "call probe" }),
  });
  assert.equal(res1.status, 200);
  const parsed1 = parseSseText(await res1.text());
  const done1 = parsed1.events.find((ev) => ev.json?.type === "response.completed")?.json?.response as {
    id?: string;
    usage?: unknown;
    output?: Array<Record<string, unknown>>;
  };
  assert.equal(done1.id, "resp_r03_1");
  assert.deepEqual(done1.usage, { input_tokens: 15, output_tokens: 7, total_tokens: 22 });
  assert.equal(done1.output?.[0]?.id, "fc_r03_1");
  assert.equal(done1.output?.[0]?.call_id, "call_r03_1");
  assert.equal(done1.output?.[0]?.name, "probe");
  assert.equal(done1.output?.[0]?.arguments, "{\"q\":\"ok\"}");

  const turn2Input = [{ type: "function_call_output", call_id: "call_r03_1", output: "probe-result" }];
  const res2 = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r03", input: turn2Input }),
  });
  assert.equal(res2.status, 200);
  const parsed2 = parseSseText(await res2.text());
  const text2 = parsed2.events
    .filter((ev) => ev.json?.type === "response.output_text.delta")
    .map((ev) => String(ev.json?.delta ?? ""))
    .join("");
  assert.equal(text2, "tool-resumed-ok");
  const done2 = parsed2.events.find((ev) => ev.json?.type === "response.completed")?.json?.response as {
    id?: string;
    usage?: unknown;
  };
  assert.equal(done2.id, "resp_r03_2");
  assert.deepEqual(done2.usage, { input_tokens: 25, output_tokens: 6, total_tokens: 31 });

  const inspect = await controlInspect(baseUrl);
  assert.deepEqual(inspect.dispatchesByTarget, { p1: 2, p2: 0 });
  assert.equal(inspect.dispatches.length, 2);
  assert.deepEqual((inspect.dispatches[1]!.body as { input?: unknown }).input, turn2Input);
}

async function verifyR04(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R04");

  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r04", input: "abort" }),
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  while (!text.includes("\"delta\":\"abort-me\"")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "R04 ended before abort-me delta");
    text += decoder.decode(chunk.value, { stream: true });
  }

  controller.abort();
  await reader.cancel().catch(() => {});

  const deadline = Date.now() + 2000;
  let inspect = await controlInspect(baseUrl);
  while (!inspect.dispatches[0]?.aborted && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    inspect = await controlInspect(baseUrl);
  }

  assert.equal(inspect.dispatches.length, 1);
  assert.deepEqual(inspect.dispatchesByTarget, { p1: 1, p2: 0 });
  assert.equal(inspect.dispatches[0]!.aborted, true, "R04 must observe client abort");
  assert.equal(typeof inspect.dispatches[0]!.abortedAtMs, "number");
  assert.equal(inspect.dispatches[0]!.completed, false);
}

async function verifyR05AndR06(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R05");

  const p1Res = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r05", input: "failover" }),
  });
  assert.equal(p1Res.status, 200);
  assert.equal(p1Res.headers.get("x-ratelimit-remaining-requests"), "0");
  assert.equal(p1Res.headers.get("x-codex-primary-used-percent"), "99");
  const p1Parsed = parseSseText(await p1Res.text());
  assert.deepEqual(
    p1Parsed.events.map((ev) => ev.json?.type),
    ["codex.rate_limits", "codex.response.metadata", "response.created", "response.in_progress", "error"],
  );
  assert.equal(p1Parsed.events.at(-1)?.json?.status, 503);

  const p2Res = await fetch(`${baseUrl}/p2/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r05", input: "failover" }),
  });
  assert.equal(p2Res.status, 200);
  assert.equal(p2Res.headers.get("x-ratelimit-remaining-requests"), "100");
  const p2Parsed = parseSseText(await p2Res.text());
  const p2Done = p2Parsed.events.find((ev) => ev.json?.type === "response.completed")?.json?.response as {
    id?: string;
    usage?: unknown;
  };
  assert.equal(p2Done.id, "resp_p2");
  assert.deepEqual(p2Done.usage, { input_tokens: 20, output_tokens: 10, total_tokens: 30 });

  const r05Inspect = await controlInspect(baseUrl);
  assert.deepEqual(r05Inspect.dispatchesByTarget, { p1: 1, p2: 1 });

  await controlReset(baseUrl, "R06");
  const r06Res = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r06", input: "post-output" }),
  });
  assert.equal(r06Res.status, 200);
  const r06Parsed = parseSseText(await r06Res.text());
  assert.deepEqual(
    r06Parsed.events.map((ev) => ev.json?.type),
    [
      "codex.rate_limits",
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "error",
    ],
  );
}

async function verifyR07A(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R07A");

  const res = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r07a", input: "reset" }),
  });
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let collected = "";
  let sawError = false;

  // The close is gated: the delta arrives and the socket stays open until r07a_close is released.
  while (!collected.includes("\"delta\":\"before-reset\"")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "R07A stream ended before the before-reset delta");
    collected += decoder.decode(chunk.value, { stream: true });
  }
  await new Promise((r) => setTimeout(r, 100));
  const held = await controlInspect(baseUrl);
  assert.deepEqual(held.gates.r07a_close, { waiting: true, released: false }, "R07A must hold the close until r07a_close is released");
  assert.equal(held.activeResponses, 1, "R07A keeps the stream open while held");

  const release = await controlRelease(baseUrl, "r07a_close");
  assert.deepEqual(release, { ok: true, released: true, wasWaiting: true });

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      collected += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    sawError = true;
  }

  assert.ok(collected.includes("\"delta\":\"before-reset\""), "R07A must emit before-reset delta prior to TCP reset");
  assert.equal(sawError, true, "R07A must fail stream reading when server destroys socket mid-chunked response");

  const inspect = await controlInspect(baseUrl);
  assert.equal(inspect.dispatches.length, 1);
  assert.equal(inspect.dispatches[0]!.completed, false);
  assert.equal(inspect.dispatches[0]!.aborted, false);
  assert.equal(inspect.dispatches[0]!.statusSent, 200);
}

async function verifyR07B(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R07B");

  const res = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-r07b", input: "eof" }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("connection")?.toLowerCase(), "close", "R07B must send Connection: close");
  const raw = await res.text();
  const { events, trailing } = parseSseText(raw);

  assert.ok(events.some((ev) => ev.json?.type === "response.created"));
  assert.ok(events.some((ev) => ev.json?.type === "response.output_text.delta" && ev.json?.delta === "before-eof"));
  assert.equal(events.some((ev) => ev.json?.type === "response.completed"), false);
  assert.equal(trailing, "data: {\"type\":\"response.output_text.delta\",\"delta\":\"trun");

  // Also verify on a raw HTTP/1.1 keep-alive client socket that R07B reaches orderly TCP EOF (FIN).
  await controlReset(baseUrl, "R07B");
  const finResult = await new Promise<{ status: number; connectionHeader: string | undefined; socketEnded: boolean }>((resolve, reject) => {
    const req = http.request(
      `${baseUrl}/p1/v1/responses`,
      {
        method: "POST",
        headers: { "content-type": "application/json", connection: "keep-alive" },
      },
      (httpRes) => {
        let socketEnded = false;
        const sock = httpRes.socket;
        const onSockEnd = () => {
          socketEnded = true;
        };
        sock?.once("end", onSockEnd);
        httpRes.resume();
        httpRes.once("end", () => {
          if (socketEnded || sock?.readableEnded) {
            resolve({
              status: httpRes.statusCode ?? 0,
              connectionHeader: httpRes.headers.connection,
              socketEnded: true,
            });
            return;
          }
          const timer = setTimeout(() => {
            sock?.off("end", onSockEnd);
            resolve({
              status: httpRes.statusCode ?? 0,
              connectionHeader: httpRes.headers.connection,
              socketEnded: Boolean(sock?.readableEnded || sock?.destroyed),
            });
          }, 500);
          sock?.once("end", () => {
            clearTimeout(timer);
            resolve({
              status: httpRes.statusCode ?? 0,
              connectionHeader: httpRes.headers.connection,
              socketEnded: true,
            });
          });
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ model: "m-r07b", input: "eof-fin" }));
  });
  assert.equal(finResult.status, 200);
  assert.equal(finResult.connectionHeader?.toLowerCase(), "close");
  assert.equal(finResult.socketEnded, true, "R07B socket must reach orderly EOF (FIN) after truncated body");

  const inspect = await controlInspect(baseUrl);
  assert.equal(inspect.activeResponses, 0, "R07B must leave activeResponses===0");
  assert.equal(inspect.dispatches[0]!.completed, true);
  assert.equal(inspect.dispatches[0]!.statusSent, 200);
}

async function verifyR07C(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R07C");

  const res = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer synth-key", "user-agent": "self-check/1.0" },
    body: '{"model":"m-r07c","input":"rst","top_p":1.0}',
  });
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let collected = "";
  let sawError = false;

  // The RST is gated: the delta arrives and the socket stays open until r07c_rst is released.
  while (!collected.includes("\"delta\":\"before-rst\"")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "R07C stream ended before the before-rst delta");
    collected += decoder.decode(chunk.value, { stream: true });
  }
  await new Promise((r) => setTimeout(r, 100));
  const held = await controlInspect(baseUrl);
  assert.equal(held.gates.r07c_rst?.waiting, true, "R07C must hold the RST until r07c_rst is released");
  assert.equal(held.gates.r07c_rst?.released, false);
  assert.equal(held.dispatches[0]!.rstInjected, false, "R07C must not inject the RST before release");
  assert.equal(held.activeResponses, 1, "R07C keeps the stream open while held");

  const release = await controlRelease(baseUrl, "r07c_rst");
  assert.deepEqual(release, { ok: true, released: true, wasWaiting: true });

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      collected += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    sawError = true;
  }

  assert.ok(collected.includes("\"delta\":\"before-rst\""), "R07C must emit before-rst delta prior to TCP RST");
  assert.equal(sawError, true, "R07C must fail stream reading when server sends TCP RST");

  const inspect = await controlInspect(baseUrl);
  assert.equal(inspect.activeResponses, 0, "R07C must leave activeResponses===0");
  assert.equal(inspect.dispatches.length, 1);
  assert.equal(inspect.dispatches[0]!.completed, false);
  assert.equal(inspect.dispatches[0]!.aborted, false);
  assert.equal(inspect.dispatches[0]!.statusSent, 200);
  assert.equal(inspect.dispatches[0]!.rstInjected, true, "R07C must record rstInjected===true");
  assert.equal(inspect.dispatches[0]!.headers["authorization"], "Bearer synth-key");
  // The comparator decides what may differ, so the upstream records every header and the exact body.
  assert.equal(inspect.dispatches[0]!.headers["host"], new URL(baseUrl).host);
  assert.equal(inspect.dispatches[0]!.headers["user-agent"], "self-check/1.0");
  assert.equal(Buffer.from(inspect.dispatches[0]!.bodyBase64, "base64").toString("utf8"), '{"model":"m-r07c","input":"rst","top_p":1.0}');
}

async function verifyR08(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R08");

  const p1Ok = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-ok", input: "t3" }),
  });
  assert.equal(p1Ok.status, 200);
  const p1Parsed = parseSseText(await p1Ok.text());
  const p1Done = p1Parsed.events.find((ev) => ev.json?.type === "response.completed")?.json?.response as {
    usage?: unknown;
  };
  assert.deepEqual(p1Done.usage, { input_tokens: 100, output_tokens: 40, total_tokens: 140 });

  const failRes = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-fail", input: "t1" }),
  });
  assert.equal(failRes.status, 400);
  const failBody = (await failRes.json()) as { error?: { type?: string; code?: string; message?: string } };
  assert.deepEqual(failBody, {
    error: { type: "invalid_request_error", code: "invalid_request", message: "synthetic 400" },
  });

  const comboRes = await fetch(`${baseUrl}/p1/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-combo-fail", input: "t2" }),
  });
  assert.equal(comboRes.status, 200);
  const comboParsed = parseSseText(await comboRes.text());
  assert.equal(comboParsed.events.at(-1)?.json?.type, "error");
  assert.equal(comboParsed.events.at(-1)?.json?.status, 503);

  const p2Ok = await fetch(`${baseUrl}/p2/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m-ok", input: "t3-p2" }),
  });
  assert.equal(p2Ok.status, 200);
  const p2Parsed = parseSseText(await p2Ok.text());
  const p2Done = p2Parsed.events.find((ev) => ev.json?.type === "response.completed")?.json?.response as {
    usage?: unknown;
  };
  assert.deepEqual(p2Done.usage, { input_tokens: 200, output_tokens: 50, total_tokens: 250 });

  const inspect = await controlInspect(baseUrl);
  assert.deepEqual(inspect.dispatchesByTarget, { p1: 3, p2: 1 });
  assert.equal(inspect.dispatches.length, 4);

  // Verify HTTP keep-alive socket reuse still counts each HTTP POST request accurately.
  await controlReset(baseUrl, "R08");
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const postKeepAlive = (model: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          `${baseUrl}/p1/v1/responses`,
          {
            method: "POST",
            agent,
            headers: { "content-type": "application/json", connection: "keep-alive" },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ model, input: "ka" }));
      });

    const ka1 = await postKeepAlive("m-ok");
    const ka2 = await postKeepAlive("m-fail");
    assert.equal(ka1.status, 200);
    assert.equal(ka2.status, 400);
    const kaInspect = await controlInspect(baseUrl);
    assert.equal(kaInspect.dispatches.length, 2);
    assert.deepEqual(kaInspect.dispatchesByTarget, { p1: 2, p2: 0 });
  } finally {
    agent.destroy();
  }
}

async function postResponses(baseUrl: string, target: "p1" | "p2", body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/${target}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** R09: p1 always fails before output with HTTP 503; p2 serves unless the turn is "r09-t3". */
async function verifyR09(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R09");
  const p1 = await postResponses(baseUrl, "p1", { model: "m-r09-a", input: [{ role: "user", content: "r09-t1" }] });
  assert.equal(p1.status, 503);
  assert.deepEqual(await p1.json(), {
    error: { type: "server_error", code: "server_is_overloaded", message: "synthetic r09 overload" },
  });

  const ok = await postResponses(baseUrl, "p2", { model: "m-r09-b", input: [{ role: "user", content: "r09-t2" }] });
  assert.equal(ok.status, 200);
  const okEvents = parseSseText(await ok.text()).events;
  assert.equal(okEvents.find((ev) => ev.json?.type === "response.completed") !== undefined, true);

  const second = await postResponses(baseUrl, "p2", { model: "m-r09-b", input: "r09-t2" });
  assert.ok((await second.text()).includes("response.completed"));
  // The third turn fails on p2 too, inside a 200 SSE stream and before any output.
  const failed = await postResponses(baseUrl, "p2", { model: "m-r09-b", input: [{ role: "user", content: "r09-t3" }] });
  assert.equal(failed.status, 200);
  const failedEvents = parseSseText(await failed.text()).events;
  assert.equal(failedEvents.some((ev) => ev.json?.type === "response.output_text.delta"), false);
  const last = failedEvents.at(-1)?.json as { type?: string; status?: number; error?: { code?: string } } | undefined;
  assert.equal(last?.type, "error");
  assert.equal(last?.status, 503);
  assert.equal(last?.error?.code, "server_is_overloaded");

  const inspect = await controlInspect(baseUrl);
  assert.deepEqual(inspect.dispatchesByTarget, { p1: 1, p2: 3 });
  assert.deepEqual(inspect.dispatches.map((d) => d.statusSent), [503, 200, 200, 200]);
}

/** R10: one ordinary p2 turn with fixed usage so every /api/usage range counts it. */
async function verifyR10(baseUrl: string): Promise<void> {
  await controlReset(baseUrl, "R10");
  const res = await postResponses(baseUrl, "p2", { model: "m2", input: [{ role: "user", content: "r10-usage-row" }] });
  assert.equal(res.status, 200);
  const events = parseSseText(await res.text()).events;
  const done = events.find((ev) => ev.json?.type === "response.completed")?.json?.response as { usage?: unknown };
  assert.deepEqual(done.usage, { input_tokens: 4, output_tokens: 3, total_tokens: 7 });
  const inspect = await controlInspect(baseUrl);
  assert.deepEqual(inspect.dispatchesByTarget, { p1: 0, p2: 1 });
}

async function stopServer(child: ChildProcessByStdio<null, Readable, Readable>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("server did not exit cleanly on SIGTERM within 2000ms"));
    }, 2000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  child.kill("SIGTERM");
  const outcome = await exited;
  assert.equal(outcome.code, 0, `expected clean exit code 0 on SIGTERM, got code=${String(outcome.code)} signal=${String(outcome.signal)}`);
}

async function verifyControlAndEpochIsolation(baseUrl: string): Promise<void> {
  const { hostname, port } = new URL(baseUrl);
  const portNum = Number(port);

  const sendTruncatedPost = (path: string, partialBody: string, declaredLength: number) =>
    new Promise<void>((resolve, reject) => {
      const sock = net.connect(portNum, hostname, () => {
        sock.write(
          `POST ${path} HTTP/1.1\r\nHost: ${hostname}:${portNum}\r\nContent-Type: application/json\r\nContent-Length: ${declaredLength}\r\nConnection: close\r\n\r\n${partialBody}`,
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 25);
      });
      sock.on("error", reject);
    });

  // 1. Aborted /control/reset upload MUST NOT change scenario.
  await controlReset(baseUrl, "R01");
  await sendTruncatedPost("/control/reset", '{"scenario":"R02"}', 40);
  await new Promise((r) => setTimeout(r, 30));
  const afterAbortedReset = await controlInspect(baseUrl);
  assert.equal(afterAbortedReset.scenario, "R01", "aborted /control/reset upload must not mutate scenario");

  // 2. Aborted /control/release upload MUST NOT release the gate.
  await sendTruncatedPost("/control/release", "{}", 40);
  await new Promise((r) => setTimeout(r, 30));
  const afterAbortedRelease = await controlInspect(baseUrl);
  assert.equal(
    afterAbortedRelease.gates.r01_completion!.released,
    false,
    "aborted /control/release upload must not release gate",
  );

  const waitForAdmitted = async (expectedMin: number) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const snap = await controlInspect(baseUrl);
      if (snap.admittedRequests >= expectedMin) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out waiting for admittedRequests >= ${expectedMin}`);
  };

  // 2b. Invalid /control/release bodies ({"gate":null}, []) must return 400 without releasing gate.
  await controlReset(baseUrl, "R01");
  for (const badBody of ['{"gate":null}', "[]", '{"gate":"unknown"}']) {
    const badRes = await fetch(`${baseUrl}/control/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: badBody,
    });
    assert.equal(badRes.status, 400, `expected 400 for invalid release body ${badBody}`);
  }
  const afterBadRelease = await controlInspect(baseUrl);
  assert.equal(afterBadRelease.gates.r01_completion!.released, false, "invalid release body must not open gate");

  // 3. Pending /p1/v1/responses upload when /control/reset runs MUST be cancelled and not recorded.
  await controlReset(baseUrl, "R01");
  const uploadResult = await new Promise<{ closed: boolean; data: string }>((resolve, reject) => {
    const body = JSON.stringify({ model: "m-r01", input: "slow-upload" });
    const sock = net.connect(portNum, hostname, async () => {
      try {
        sock.write(
          `POST /p1/v1/responses HTTP/1.1\r\nHost: ${hostname}:${portNum}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, 5)}`,
        );
        await waitForAdmitted(1);
        await controlReset(baseUrl, "R08");
        await new Promise((r) => setTimeout(r, 15));
        if (!sock.destroyed) {
          sock.write(body.slice(5));
        }
      } catch (err) {
        sock.destroy();
        reject(err);
      }
    });
    let data = "";
    sock.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    sock.on("close", () => resolve({ closed: true, data }));
    sock.on("error", () => resolve({ closed: true, data }));
    setTimeout(() => {
      sock.destroy();
      reject(new Error("timed out waiting for cancelled upload socket to close"));
    }, 2000).unref();
  });
  assert.equal(uploadResult.closed, true);
  assert.equal(uploadResult.data, "", "reset-cancelled upload must not stream scenario bytes");
  const afterCancelledUpload = await controlInspect(baseUrl);
  assert.equal(afterCancelledUpload.scenario, "R08");
  assert.equal(afterCancelledUpload.dispatches.length, 0, "cancelled upload must not pollute new epoch dispatches");

  // 4. /control/release crossing a reset MUST be rejected (409) and MUST NOT release the new epoch's gate.
  await controlReset(baseUrl, "R01");
  const staleReleaseResponse = await new Promise<string>((resolve, reject) => {
    const body = JSON.stringify({ gate: "r01_completion" });
    const sock = net.connect(portNum, hostname, async () => {
      try {
        sock.write(
          `POST /control/release HTTP/1.1\r\nHost: ${hostname}:${portNum}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body.slice(0, 4)}`,
        );
        await waitForAdmitted(1);
        await controlReset(baseUrl, "R01");
        sock.write(body.slice(4));
      } catch (err) {
        sock.destroy();
        reject(err);
      }
    });
    let resp = "";
    sock.on("data", (c) => {
      resp += c.toString("utf8");
    });
    sock.on("end", () => resolve(resp));
    sock.on("close", () => resolve(resp));
    sock.on("error", reject);
  });
  assert.ok(
    staleReleaseResponse.startsWith("HTTP/1.1 409"),
    `expected 409 for release crossing reset, got: ${JSON.stringify(staleReleaseResponse)}`,
  );
  const afterStaleRelease = await controlInspect(baseUrl);
  assert.equal(
    afterStaleRelease.gates.r01_completion!.released,
    false,
    "stale release crossing reset must not release new epoch gate",
  );
}

async function main(): Promise<void> {
  const serverPath = join(import.meta.dir, "server.ts");
  const child = spawn(process.execPath, [serverPath, "--port", "0"], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const ready = await waitForReadyLine(child);
    assert.ok(Number.isInteger(ready.port) && ready.port > 0, `invalid port: ${String(ready.port)}`);
    assert.equal(ready.baseUrl, `http://127.0.0.1:${ready.port}`);

    const healthRes = await fetch(`${ready.baseUrl}/control/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true });

    await verifyR01(ready.baseUrl);
    await verifyR02(ready.baseUrl);
    await verifyR03(ready.baseUrl);
    await verifyR04(ready.baseUrl);
    await verifyR05AndR06(ready.baseUrl);
    await verifyR07A(ready.baseUrl);
    await verifyR07B(ready.baseUrl);
    await verifyR07C(ready.baseUrl);
    await verifyR08(ready.baseUrl);
    await verifyR09(ready.baseUrl);
    await verifyR10(ready.baseUrl);
    await verifyControlAndEpochIsolation(ready.baseUrl);

    await stopServer(child);

    // Verify concurrent close() calls share the same shutdown promise and wait for full close.
    const inProc = await startUpstreamServer({ port: 0 });
    const [p1, p2] = [inProc.close(), inProc.close()];
    assert.strictEqual(p1, p2, "concurrent close() calls must return the same shutdown promise");
    await Promise.all([p1, p2]);

    console.log("upstream self-check passed: health, R01, R02, R03, R04, R05, R06, R07A, R07B, R07C, R08, R09, R10, epoch-isolation, concurrent-close, SIGTERM");
  } catch (err) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    throw err;
  }
}

await main();
