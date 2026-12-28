/**
 * Self-check-only loopback synthetic upstream stub implementing the frozen M1-v1
 * V<->F control and scenario contract.
 *
 * Integration runs inject Lane F's `native/ocx-e2e/upstream/server.ts` via
 * `--upstream-script`, `--upstream-cmd`, or `--upstream-url`.
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { connectionNumber, pairHeaders } from "../upstream/server";
import type { OtherRequest, ScenarioId, TargetName, UpstreamDispatchRecord } from "./types";

const VALID_SCENARIOS = new Set<ScenarioId>([
  "R01",
  "R02",
  "R03",
  "R04",
  "R05",
  "R06",
  "R07A",
  "R07B",
  "R07C",
  "R09",
  "R10",
  "R08",
]);

interface GateState {
  waiting: boolean;
  released: boolean;
  waiters: Set<(released: boolean) => void>;
}

type StubGateName = "r01_completion" | "r07a_close" | "r07c_rst";
const STUB_GATE_NAMES: readonly StubGateName[] = ["r01_completion", "r07a_close", "r07c_rst"];

interface EpochState {
  scenario: ScenarioId;
  dispatches: UpstreamDispatchRecord[];
  gates: Record<StubGateName, GateState>;
  activeAborts: Set<AbortController>;
  activeResponses: Set<ServerResponse>;
  receivedRequests: number;
  otherRequests: OtherRequest[];
  resetting: boolean;
}

function createEpoch(scenario: ScenarioId): EpochState {
  return {
    scenario,
    dispatches: [],
    gates: {
      r01_completion: { waiting: false, released: false, waiters: new Set() },
      r07a_close: { waiting: false, released: false, waiters: new Set() },
      r07c_rst: { waiting: false, released: false, waiters: new Set() },
    },
    activeAborts: new Set(),
    activeResponses: new Set(),
    receivedRequests: 0,
    otherRequests: [],
    resetting: false,
  };
}

let activeEpoch: EpochState = createEpoch("R01");

function destroyResponseHard(res: ServerResponse, req?: IncomingMessage): void {
  const sock = req?.socket ?? res.socket;
  if (sock && !sock.destroyed) {
    sock.destroy();
    return;
  }
  if (!res.destroyed && !res.writableEnded) {
    res.destroy();
  }
}

function teardownEpoch(ep: EpochState): void {
  ep.resetting = true;
  for (const gate of Object.values(ep.gates)) {
    const waiters = Array.from(gate.waiters);
    gate.waiters.clear();
    gate.waiting = false;
    for (const settle of waiters) settle(false);
  }
  for (const controller of ep.activeAborts) {
    if (!controller.signal.aborted) controller.abort();
  }
  ep.activeAborts.clear();
  for (const res of ep.activeResponses) {
    if (!res.destroyed && !res.writableEnded) {
      destroyResponseHard(res);
    }
  }
  ep.activeResponses.clear();
}

function resetState(scenario: ScenarioId): void {
  teardownEpoch(activeEpoch);
  activeEpoch = createEpoch(scenario);
}

function releaseGate(ep: EpochState, name: StubGateName): { released: boolean; wasWaiting: boolean } {
  const gate = ep.gates[name];
  const wasWaiting = gate.waiters.size > 0;
  gate.released = true;
  gate.waiting = false;
  const waiters = Array.from(gate.waiters);
  gate.waiters.clear();
  for (const settle of waiters) settle(true);
  return { released: true, wasWaiting };
}

function waitForGate(ep: EpochState, name: StubGateName, signal: AbortSignal): Promise<boolean> {
  const gate = ep.gates[name];
  if (ep.resetting || signal.aborted) return Promise.resolve(false);
  if (gate.released) return Promise.resolve(true);
  gate.waiting = true;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (released: boolean) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      gate.waiters.delete(onSettle);
      gate.waiting = gate.waiters.size > 0;
      resolve(released);
    };
    const onSettle = (released: boolean) => finish(released);
    const onAbort = () => finish(false);
    gate.waiters.add(onSettle);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface ReceivedBody {
  bytes: Buffer;
  raw: string;
  aborted: boolean;
}

function readBody(req: IncomingMessage, signal?: AbortSignal): Promise<ReceivedBody> {
  if (signal?.aborted || req.aborted || (!req.complete && req.destroyed)) {
    return Promise.resolve({ bytes: Buffer.alloc(0), raw: "", aborted: true });
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (aborted: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      const bytes = Buffer.concat(chunks);
      resolve({ bytes, raw: bytes.toString("utf8"), aborted });
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    };
    const onEnd = () => finish(false);
    const onAborted = () => finish(true);
    const onClose = () => {
      if (!req.complete) finish(true);
    };
    const onSignalAbort = () => finish(true);
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onAborted);
      req.off("close", onClose);
      req.off("error", onError);
      signal?.removeEventListener("abort", onSignalAbort);
    };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("aborted", onAborted);
    req.once("close", onClose);
    req.once("error", onError);
    signal?.addEventListener("abort", onSignalAbort, { once: true });
  });
}

/** A request whose body has not arrived yet. */
function openRequest(req: IncomingMessage): OtherRequest {
  return { method: req.method ?? "", path: req.url ?? "", rawHeaders: pairHeaders(req.rawHeaders), bodyBase64: null, aborted: false };
}

/** How long an inspection waits for the end of the requests that are still open. */
const OPEN_REQUEST_WAIT_MS = 1_000;

async function waitForOpenRequests(requests: readonly OtherRequest[]): Promise<void> {
  const deadline = Date.now() + OPEN_REQUEST_WAIT_MS;
  while (requests.some((request) => request.bodyBase64 === null) && Date.now() < deadline) await Bun.sleep(5);
}

function sseFrame(eventType: string | null, payload: unknown, opts?: { spaceless?: boolean; eol?: string }): string {
  const eol = opts?.eol ?? "\n";
  const prefix = opts?.spaceless ? "data:" : "data: ";
  const lines: string[] = [];
  if (eventType !== null) {
    lines.push(`event: ${eventType}`);
  }
  lines.push(`${prefix}${JSON.stringify(payload)}`);
  return `${lines.join(eol)}${eol}${eol}`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(raw),
  });
  res.end(raw);
}

function startSse(res: ServerResponse, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    ...extraHeaders,
  });
  res.flushHeaders();
}

function writeAndFlush(res: ServerResponse, chunk: string | Uint8Array): void {
  if (!res.destroyed && !res.writableEnded) {
    res.write(chunk);
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve(false);
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function sendPreOutputOverloadP1(res: ServerResponse, record: UpstreamDispatchRecord): void {
  record.statusSent = 200;
  startSse(res, {
    "x-ratelimit-remaining-requests": "0",
    "x-codex-primary-used-percent": "99",
  });
  writeAndFlush(
    res,
    sseFrame("codex.rate_limits", {
      type: "codex.rate_limits",
      rate_limits: { primary: { used_percent: 99, window_minutes: 10080 } },
    }),
  );
  writeAndFlush(
    res,
    sseFrame("codex.response.metadata", {
      type: "codex.response.metadata",
      headers: { "x-ratelimit-remaining-requests": "0" },
    }),
  );
  writeAndFlush(
    res,
    sseFrame("response.created", {
      type: "response.created",
      response: { id: "resp_p1", object: "response", status: "in_progress", output: [] },
    }),
  );
  writeAndFlush(
    res,
    sseFrame("response.in_progress", {
      type: "response.in_progress",
      response: { id: "resp_p1", object: "response", status: "in_progress", output: [] },
    }),
  );
  writeAndFlush(
    res,
    sseFrame("error", {
      type: "error",
      status: 503,
      error: {
        type: "server_error",
        code: "server_is_overloaded",
        message: "p1 overloaded",
      },
    }),
  );
  record.completed = true;
  res.end();
}

function sendSimpleCompleted(
  res: ServerResponse,
  record: UpstreamDispatchRecord,
  opts: {
    responseId: string;
    itemId: string;
    text: string;
    usage: { input_tokens: number; output_tokens: number; total_tokens: number };
    extraHeaders?: Record<string, string>;
  },
): void {
  record.statusSent = 200;
  startSse(res, opts.extraHeaders);
  writeAndFlush(
    res,
    sseFrame("response.created", {
      type: "response.created",
      response: { id: opts.responseId, object: "response", status: "in_progress", output: [] },
    }),
  );
  writeAndFlush(
    res,
    sseFrame("response.output_item.added", {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: opts.itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
    }),
  );
  writeAndFlush(
    res,
    sseFrame("response.content_part.added", {
      type: "response.content_part.added",
      item_id: opts.itemId,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    }),
  );
  writeAndFlush(
    res,
    sseFrame("response.output_text.delta", {
      type: "response.output_text.delta",
      item_id: opts.itemId,
      output_index: 0,
      content_index: 0,
      delta: opts.text,
    }),
  );
  writeAndFlush(
    res,
    sseFrame("response.output_item.done", {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        id: opts.itemId,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: opts.text, annotations: [] }],
      },
    }),
  );
  writeAndFlush(
    res,
    sseFrame("response.completed", {
      type: "response.completed",
      response: {
        id: opts.responseId,
        object: "response",
        status: "completed",
        output: [
          {
            id: opts.itemId,
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: opts.text, annotations: [] }],
          },
        ],
        usage: opts.usage,
      },
    }),
  );
  record.completed = true;
  res.end();
}

async function handleUpstreamPost(
  req: IncomingMessage,
  res: ServerResponse,
  target: TargetName,
  pathname: string,
): Promise<void> {
  const ep = activeEpoch;
  const abortController = new AbortController();
  ep.activeAborts.add(abortController);
  ep.activeResponses.add(res);
  ep.receivedRequests += 1;
  // Kept with the other requests until it becomes a dispatch. An upload that breaks off stays there.
  const upload = openRequest(req);
  ep.otherRequests.push(upload);

  let onReqAborted: (() => void) | null = null;
  let onResClose: (() => void) | null = null;

  try {
    const body = await readBody(req, abortController.signal);
    if (body.aborted || ep.resetting || ep !== activeEpoch || abortController.signal.aborted || res.destroyed) {
      Object.assign(upload, { bodyBase64: body.bytes.toString("base64"), aborted: true });
      destroyResponseHard(res, req);
      return;
    }
    ep.otherRequests.splice(ep.otherRequests.indexOf(upload), 1);

    const rawBody = body.raw;
    let parsedBody: unknown = rawBody;
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      parsedBody = rawBody;
    }

    const headers: Record<string, string> = {};
    for (const k of Object.keys(req.headers).sort()) {
      const lower = k.toLowerCase();
      const v = req.headers[k];
      if (typeof v === "string") headers[lower] = v;
      else if (Array.isArray(v)) headers[lower] = v.join(", ");
    }

    const record: UpstreamDispatchRecord = {
      seq: ep.dispatches.length + 1,
      target,
      scenario: ep.scenario,
      method: req.method ?? "POST",
      path: req.url ?? pathname,
      headers,
      connection: connectionNumber(req.socket),
      rawHeaders: pairHeaders(req.rawHeaders),
      body: parsedBody,
      bodyBase64: body.bytes.toString("base64"),
      startedAtMs: Date.now(),
      aborted: false,
      abortedAtMs: null,
      completed: false,
      statusSent: null,
      rstInjected: false,
    };
    ep.dispatches.push(record);

    const markAborted = () => {
      if (ep.resetting) return;
      if (!record.completed && !record.aborted) {
        record.aborted = true;
        record.abortedAtMs = Date.now();
      }
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
    };
    onReqAborted = () => markAborted();
    onResClose = () => {
      if (!res.writableEnded) {
        markAborted();
      }
    };
    req.on("aborted", onReqAborted);
    res.on("close", onResClose);

    if (ep.scenario === "R01") {
    record.statusSent = 200;
    startSse(res);
    writeAndFlush(
      res,
      sseFrame("response.created", {
        type: "response.created",
        response: { id: "resp_r01", object: "response", status: "in_progress", output: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_r01", type: "message", status: "in_progress", role: "assistant", content: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.content_part.added", {
        type: "response.content_part.added",
        item_id: "msg_r01",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: "msg_r01",
        output_index: 0,
        content_index: 0,
        delta: "first",
      }),
    );

    const released = await waitForGate(ep, "r01_completion", abortController.signal);
    if (!released || ep.resetting || abortController.signal.aborted || res.destroyed) {
      return;
    }

    writeAndFlush(
      res,
      sseFrame("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: "msg_r01",
        output_index: 0,
        content_index: 0,
        delta: " second",
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: "msg_r01",
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: "first second", annotations: [] }],
        },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.completed", {
        type: "response.completed",
        response: {
          id: "resp_r01",
          object: "response",
          status: "completed",
          output: [
            {
              id: "msg_r01",
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: "first second", annotations: [] }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      }),
    );
    record.completed = true;
    res.end();
    return;
  }

  if (ep.scenario === "R02") {
    record.statusSent = 200;
    startSse(res);
    const wire = [
      sseFrame("response.created", {
        type: "response.created",
        response: { id: "resp_r02", object: "response", status: "in_progress", output: [] },
      }, { eol: "\r\n" }),
      sseFrame("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_r02", type: "message", status: "in_progress", role: "assistant", content: [] },
      }, { eol: "\r" }),
      sseFrame(null, {
        type: "response.output_text.delta",
        item_id: "msg_r02",
        output_index: 0,
        content_index: 0,
        delta: "한글테스트",
      }, { spaceless: true, eol: "\r\n" }),
      sseFrame(null, {
        type: "response.output_text.delta",
        item_id: "msg_r02",
        output_index: 0,
        content_index: 0,
        delta: "𐐀🚀",
      }, { spaceless: true, eol: "\n" }),
      sseFrame("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 1,
        item: {
          id: "fc_r02_1",
          type: "function_call",
          status: "in_progress",
          call_id: "call_r02_1",
          name: "unicode_echo",
          arguments: "",
        },
      }, { eol: "\r\n" }),
      sseFrame("response.function_call_arguments.delta", {
        type: "response.function_call_arguments.delta",
        item_id: "fc_r02_1",
        output_index: 1,
        delta: '{"text":"한글𐐀"}',
      }, { spaceless: true, eol: "\r\n" }),
      sseFrame("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 1,
        item: {
          id: "fc_r02_1",
          type: "function_call",
          status: "completed",
          call_id: "call_r02_1",
          name: "unicode_echo",
          arguments: '{"text":"한글𐐀"}',
        },
      }, { eol: "\r\n" }),
      sseFrame("response.completed", {
        type: "response.completed",
        response: {
          id: "resp_r02",
          object: "response",
          status: "completed",
          output: [
            {
              id: "msg_r02",
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: "한글테스트𐐀🚀", annotations: [] }],
            },
            {
              id: "fc_r02_1",
              type: "function_call",
              status: "completed",
              call_id: "call_r02_1",
              name: "unicode_echo",
              arguments: '{"text":"한글𐐀"}',
            },
          ],
          usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
        },
      }, { spaceless: true, eol: "\r\n" }),
    ].join("");

    const bytes = new TextEncoder().encode(wire);
    const stepSizes = [2, 3, 5, 2, 4, 3];
    let offset = 0;
    let stepIdx = 0;
    while (offset < bytes.length && !abortController.signal.aborted) {
      const size = stepSizes[stepIdx % stepSizes.length]!;
      stepIdx++;
      writeAndFlush(res, bytes.subarray(offset, Math.min(offset + size, bytes.length)));
      offset += size;
    }
    record.completed = true;
    res.end();
    return;
  }

  if (ep.scenario === "R03") {
    const p1Count = ep.dispatches.filter((d) => d.target === "p1").length;
    if (p1Count === 1) {
      record.statusSent = 200;
      startSse(res);
      writeAndFlush(
        res,
        sseFrame("response.created", {
          type: "response.created",
          response: { id: "resp_r03_1", object: "response", status: "in_progress", output: [] },
        }),
      );
      writeAndFlush(
        res,
        sseFrame("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            id: "fc_r03_1",
            type: "function_call",
            status: "in_progress",
            call_id: "call_r03_1",
            name: "probe",
            arguments: "",
          },
        }),
      );
      writeAndFlush(
        res,
        sseFrame("response.function_call_arguments.delta", {
          type: "response.function_call_arguments.delta",
          item_id: "fc_r03_1",
          output_index: 0,
          delta: '{"q":"ok"}',
        }),
      );
      writeAndFlush(
        res,
        sseFrame("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "fc_r03_1",
            type: "function_call",
            status: "completed",
            call_id: "call_r03_1",
            name: "probe",
            arguments: '{"q":"ok"}',
          },
        }),
      );
      writeAndFlush(
        res,
        sseFrame("response.completed", {
          type: "response.completed",
          response: {
            id: "resp_r03_1",
            object: "response",
            status: "completed",
            output: [
              {
                id: "fc_r03_1",
                type: "function_call",
                status: "completed",
                call_id: "call_r03_1",
                name: "probe",
                arguments: '{"q":"ok"}',
              },
            ],
            usage: { input_tokens: 15, output_tokens: 7, total_tokens: 22 },
          },
        }),
      );
      record.completed = true;
      res.end();
      return;
    }

    sendSimpleCompleted(res, record, {
      responseId: "resp_r03_2",
      itemId: "msg_r03_2",
      text: "tool-resumed-ok",
      usage: { input_tokens: 25, output_tokens: 6, total_tokens: 31 },
    });
    return;
  }

  if (ep.scenario === "R04") {
    if (target === "p2") {
      sendSimpleCompleted(res, record, {
        responseId: "resp_r04_p2",
        itemId: "msg_r04_p2",
        text: "unexpected-p2",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
      return;
    }
    record.statusSent = 200;
    startSse(res);
    writeAndFlush(
      res,
      sseFrame("response.created", {
        type: "response.created",
        response: { id: "resp_r04", object: "response", status: "in_progress", output: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_r04", type: "message", status: "in_progress", role: "assistant", content: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.content_part.added", {
        type: "response.content_part.added",
        item_id: "msg_r04",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: "msg_r04",
        output_index: 0,
        content_index: 0,
        delta: "abort-me",
      }),
    );
    // Keep stream open until client aborts, reset runs, or safety timeout expires.
    const timedOutWithoutAbort = await sleepAbortable(15_000, abortController.signal);
    if (timedOutWithoutAbort && !ep.resetting && !abortController.signal.aborted && !res.destroyed && !res.writableEnded) {
      record.completed = true;
      res.end();
    }
    return;
  }

  if (ep.scenario === "R05") {
    if (target === "p1") {
      sendPreOutputOverloadP1(res, record);
      return;
    }
    sendSimpleCompleted(res, record, {
      responseId: "resp_p2",
      itemId: "msg_p2",
      text: "from-p2",
      usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
      extraHeaders: { "x-ratelimit-remaining-requests": "100" },
    });
    return;
  }

  if (ep.scenario === "R06") {
    if (target === "p2") {
      sendSimpleCompleted(res, record, {
        responseId: "resp_r06_p2",
        itemId: "msg_r06_p2",
        text: "unexpected-p2",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
      return;
    }
    record.statusSent = 200;
    startSse(res);
    writeAndFlush(
      res,
      sseFrame("codex.rate_limits", {
        type: "codex.rate_limits",
        rate_limits: { primary: { used_percent: 50, window_minutes: 10080 } },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.created", {
        type: "response.created",
        response: { id: "resp_r06", object: "response", status: "in_progress", output: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.in_progress", {
        type: "response.in_progress",
        response: { id: "resp_r06", object: "response", status: "in_progress", output: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_r06", type: "message", status: "in_progress", role: "assistant", content: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: "msg_r06",
        output_index: 0,
        content_index: 0,
        delta: "partial",
      }),
    );
    writeAndFlush(
      res,
      sseFrame("error", {
        type: "error",
        status: 503,
        error: {
          type: "server_error",
          code: "server_is_overloaded",
          message: "post-output overload",
        },
      }),
    );
    record.completed = true;
    res.end();
    return;
  }

  if (ep.scenario === "R07A") {
    record.statusSent = 200;
    startSse(res);
    writeAndFlush(
      res,
      sseFrame("response.created", {
        type: "response.created",
        response: { id: "resp_r07a", object: "response", status: "in_progress", output: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: "msg_r07a",
        output_index: 0,
        content_index: 0,
        delta: "before-reset",
      }),
    );
    // Close only after the client has the delta (same contract as upstream/server.ts).
    const released = await waitForGate(ep, "r07a_close", abortController.signal);
    if (!released || ep.resetting || res.destroyed) return;
    req.socket.destroy();
    return;
  }

  if (ep.scenario === "R07B") {
    record.statusSent = 200;
    startSse(res, { connection: "close" });
    writeAndFlush(
      res,
      sseFrame("response.created", {
        type: "response.created",
        response: { id: "resp_r07b", object: "response", status: "in_progress", output: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: "msg_r07b",
        output_index: 0,
        content_index: 0,
        delta: "before-eof",
      }),
    );
    writeAndFlush(res, 'data: {"type":"response.output_text.delta","delta":"trun');
    record.completed = true;
    res.end();
    return;
  }

  if (ep.scenario === "R07C") {
    record.statusSent = 200;
    startSse(res);
    writeAndFlush(
      res,
      sseFrame("response.created", {
        type: "response.created",
        response: { id: "resp_r07c", object: "response", status: "in_progress", output: [] },
      }),
    );
    writeAndFlush(
      res,
      sseFrame("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: "msg_r07c",
        output_index: 0,
        content_index: 0,
        delta: "before-rst",
      }),
    );
    // RST only after the client has the pre-RST delta (same contract as upstream/server.ts).
    const released = await waitForGate(ep, "r07c_rst", abortController.signal);
    if (!released || ep.resetting || res.destroyed) return;
    if (!req.socket || req.socket.destroyed || typeof req.socket.resetAndDestroy !== "function") {
      throw new Error("R07C requires an active socket with resetAndDestroy() to inject true TCP RST");
    }
    record.rstInjected = true;
    req.socket.resetAndDestroy();
    return;
  }

  if (ep.scenario === "R08") {
    const model =
      parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody) && typeof (parsedBody as { model?: unknown }).model === "string"
        ? (parsedBody as { model: string }).model
        : "";
    if (target === "p1") {
      if (model === "m-fail") {
        record.statusSent = 400;
        record.completed = true;
        sendJson(res, 400, {
          error: {
            type: "invalid_request_error",
            code: "invalid_request",
            message: "synthetic 400",
          },
        });
        return;
      }
      if (model === "m-combo-fail") {
        sendPreOutputOverloadP1(res, record);
        return;
      }
      sendSimpleCompleted(res, record, {
        responseId: "resp_r08_p1",
        itemId: "msg_r08_p1",
        text: "r08-p1-ok",
        usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
      });
      return;
    }
    sendSimpleCompleted(res, record, {
      responseId: "resp_r08_p2",
      itemId: "msg_r08_p2",
      text: "r08-p2-ok",
      usage: { input_tokens: 200, output_tokens: 50, total_tokens: 250 },
      extraHeaders: { "x-ratelimit-remaining-requests": "100" },
    });
    return;
  }

  if (ep.scenario === "R09") {
    if (target === "p1") {
      record.statusSent = 503;
      record.completed = true;
      sendJson(res, 503, {
        error: { type: "server_error", code: "server_is_overloaded", message: "synthetic r09 overload" },
      });
      return;
    }
    if (JSON.stringify(parsedBody ?? null).includes("r09-t3")) {
      sendPreOutputOverloadP1(res, record);
      return;
    }
    sendSimpleCompleted(res, record, {
      responseId: `resp_r09_${record.seq}`,
      itemId: `msg_r09_${record.seq}`,
      text: "r09-p2-ok",
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    });
    return;
  }

  if (ep.scenario === "R10") {
    sendSimpleCompleted(res, record, {
      responseId: `resp_r10_${record.seq}`,
      itemId: `msg_r10_${record.seq}`,
      text: "r10-p2-ok",
      usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
    });
    return;
  }

  sendJson(res, 404, { error: "unknown_scenario" });
  } finally {
    if (onReqAborted) req.off("aborted", onReqAborted);
    if (onResClose) res.off("close", onResClose);
    ep.activeAborts.delete(abortController);
    ep.activeResponses.delete(res);
  }
}

function parsePortArg(argv: string[]): number {
  const idx = argv.indexOf("--port");
  if (idx >= 0 && argv[idx + 1] !== undefined) {
    const parsed = Number.parseInt(argv[idx + 1]!, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return 0;
}

const requestedPort = parsePortArg(process.argv.slice(2));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseControlJsonBody(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = url.pathname;
  const method = req.method ?? "GET";

  try {
    if (method === "GET" && pathname === "/control/health") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === "POST" && pathname === "/control/reset") {
      const body = await readBody(req);
      if (body.aborted || res.destroyed) {
        destroyResponseHard(res, req);
        return;
      }
      const parsed = parseControlJsonBody(body.raw);
      if (!parsed.ok || !isPlainObject(parsed.value)) {
        sendJson(res, 400, { ok: false, error: "invalid_json_body" });
        return;
      }
      const scenario = parsed.value.scenario as ScenarioId | undefined;
      if (typeof scenario !== "string" || !VALID_SCENARIOS.has(scenario)) {
        sendJson(res, 400, { ok: false, error: "invalid_scenario" });
        return;
      }
      resetState(scenario);
      sendJson(res, 200, { ok: true, scenario });
      return;
    }
    if (method === "POST" && pathname === "/control/release") {
      const targetEpoch = activeEpoch;
      const body = await readBody(req);
      if (body.aborted || res.destroyed) {
        destroyResponseHard(res, req);
        return;
      }
      const parsed = parseControlJsonBody(body.raw);
      if (!parsed.ok || !isPlainObject(parsed.value)) {
        sendJson(res, 400, { ok: false, error: "invalid_json_body" });
        return;
      }
      const hasGate = "gate" in parsed.value;
      const gateName = hasGate ? parsed.value.gate : "r01_completion";
      const knownGate = STUB_GATE_NAMES.find((name) => name === gateName);
      if (knownGate === undefined) {
        sendJson(res, 400, { ok: false, error: "unknown_gate" });
        return;
      }
      if (targetEpoch !== activeEpoch || targetEpoch.resetting) {
        sendJson(res, 409, { ok: false, error: "release_crossed_reset" });
        return;
      }
      const result = releaseGate(targetEpoch, knownGate);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (method === "GET" && pathname === "/control/inspect") {
      await waitForOpenRequests(activeEpoch.otherRequests);
      const p1 = activeEpoch.dispatches.filter((d) => d.target === "p1").length;
      const p2 = activeEpoch.dispatches.filter((d) => d.target === "p2").length;
      sendJson(res, 200, {
        scenario: activeEpoch.scenario,
        activeResponses: activeEpoch.activeResponses.size,
        receivedRequests: activeEpoch.receivedRequests,
        otherRequests: activeEpoch.otherRequests,
        dispatches: activeEpoch.dispatches,
        dispatchesByTarget: { p1, p2 },
        gates: {
          r01_completion: {
            waiting: activeEpoch.gates.r01_completion.waiting,
            released: activeEpoch.gates.r01_completion.released,
          },
          r07a_close: {
            waiting: activeEpoch.gates.r07a_close.waiting,
            released: activeEpoch.gates.r07a_close.released,
          },
          r07c_rst: {
            waiting: activeEpoch.gates.r07c_rst.waiting,
            released: activeEpoch.gates.r07c_rst.released,
          },
        },
      });
      return;
    }
    if (method === "POST" && pathname === "/p1/v1/responses") {
      await handleUpstreamPost(req, res, "p1", pathname);
      return;
    }
    if (method === "POST" && pathname === "/p2/v1/responses") {
      await handleUpstreamPost(req, res, "p2", pathname);
      return;
    }
    const other = openRequest(req);
    activeEpoch.otherRequests.push(other);
    const body = await readBody(req);
    Object.assign(other, { bodyBase64: body.bytes.toString("base64"), aborted: body.aborted });
    sendJson(res, 404, { error: "not_found", pathname });
  } catch (error) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
});

server.listen(requestedPort, "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : requestedPort;
  process.stdout.write(`READY ${JSON.stringify({ port, baseUrl: `http://127.0.0.1:${port}` })}\n`);
});

function shutdown(): void {
  teardownEpoch(activeEpoch);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
