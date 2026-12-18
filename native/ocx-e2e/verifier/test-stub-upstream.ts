/**
 * Self-check-only loopback synthetic upstream stub implementing the frozen M1-v1
 * V<->F control and scenario contract.
 *
 * Integration runs inject Lane F's `native/ocx-e2e/upstream/server.ts` via
 * `--upstream-script`, `--upstream-cmd`, or `--upstream-url`.
 */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { ScenarioId, TargetName, UpstreamDispatchRecord } from "./types";

const VALID_SCENARIOS = new Set<ScenarioId>([
  "R01",
  "R02",
  "R03",
  "R04",
  "R05",
  "R06",
  "R07A",
  "R07B",
  "R08",
]);

interface GateState {
  waiting: boolean;
  released: boolean;
  waiters: Array<() => void>;
}

let activeScenario: ScenarioId = "R01";
let dispatches: UpstreamDispatchRecord[] = [];
let r01Gate: GateState = { waiting: false, released: false, waiters: [] };
let activeCancelTimers = new Set<ReturnType<typeof setTimeout>>();

function resetState(scenario: ScenarioId): void {
  for (const timer of activeCancelTimers) clearTimeout(timer);
  activeCancelTimers.clear();
  for (const wake of r01Gate.waiters) wake();
  activeScenario = scenario;
  dispatches = [];
  r01Gate = { waiting: false, released: false, waiters: [] };
}

function releaseR01Gate(): { released: boolean; wasWaiting: boolean } {
  const wasWaiting = r01Gate.waiting;
  r01Gate.released = true;
  r01Gate.waiting = false;
  const waiters = r01Gate.waiters.splice(0, r01Gate.waiters.length);
  for (const wake of waiters) wake();
  return { released: true, wasWaiting };
}

function waitForR01Gate(signal: AbortSignal): Promise<boolean> {
  if (r01Gate.released) return Promise.resolve(true);
  if (signal.aborted) return Promise.resolve(false);
  r01Gate.waiting = true;
  return new Promise<boolean>((resolve) => {
    const onRelease = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    };
    const onAbort = () => {
      const idx = r01Gate.waiters.indexOf(onRelease);
      if (idx >= 0) r01Gate.waiters.splice(idx, 1);
      r01Gate.waiting = r01Gate.waiters.length > 0;
      resolve(false);
    };
    r01Gate.waiters.push(onRelease);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function readBodyText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      activeCancelTimers.delete(t);
      resolve();
    }, ms);
    activeCancelTimers.add(t);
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
  const rawBody = await readBodyText(req);
  let parsedBody: unknown = rawBody;
  try {
    parsedBody = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    parsedBody = rawBody;
  }

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers[k.toLowerCase()] = v;
    else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
  }

  const record: UpstreamDispatchRecord = {
    seq: dispatches.length + 1,
    target,
    scenario: activeScenario,
    method: req.method ?? "POST",
    path: pathname,
    headers,
    body: parsedBody,
    startedAtMs: Date.now(),
    aborted: false,
    abortedAtMs: null,
    completed: false,
    statusSent: null,
  };
  dispatches.push(record);

  const abortController = new AbortController();
  const markAborted = () => {
    if (!record.completed && !record.aborted) {
      record.aborted = true;
      record.abortedAtMs = Date.now();
    }
    abortController.abort();
  };
  req.on("aborted", markAborted);
  res.on("close", () => {
    if (!res.writableEnded) {
      markAborted();
    }
  });

  if (activeScenario === "R01") {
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

    const released = await waitForR01Gate(abortController.signal);
    if (!released || abortController.signal.aborted) {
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

  if (activeScenario === "R02") {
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

  if (activeScenario === "R03") {
    const p1Count = dispatches.filter((d) => d.target === "p1").length;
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

  if (activeScenario === "R04") {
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
    // Keep stream open until client aborts (or safety timeout).
    await new Promise<void>((resolve) => {
      if (abortController.signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        activeCancelTimers.delete(timer);
        resolve();
      }, 15_000);
      activeCancelTimers.add(timer);
      abortController.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          activeCancelTimers.delete(timer);
          resolve();
        },
        { once: true },
      );
    });
    if (!abortController.signal.aborted && !res.writableEnded) {
      record.completed = true;
      res.end();
    }
    return;
  }

  if (activeScenario === "R05") {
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

  if (activeScenario === "R06") {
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

  if (activeScenario === "R07A") {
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
    await sleep(25);
    req.socket.destroy();
    return;
  }

  if (activeScenario === "R07B") {
    record.statusSent = 200;
    startSse(res);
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

  if (activeScenario === "R08") {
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

  sendJson(res, 404, { error: "unknown_scenario" });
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
      const raw = await readBodyText(req);
      const parsed = raw ? (JSON.parse(raw) as { scenario?: string }) : {};
      const scenario = parsed.scenario as ScenarioId | undefined;
      if (!scenario || !VALID_SCENARIOS.has(scenario)) {
        sendJson(res, 400, { ok: false, error: "invalid_scenario" });
        return;
      }
      resetState(scenario);
      sendJson(res, 200, { ok: true, scenario });
      return;
    }
    if (method === "POST" && pathname === "/control/release") {
      await readBodyText(req);
      const result = releaseR01Gate();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (method === "GET" && pathname === "/control/inspect") {
      const p1 = dispatches.filter((d) => d.target === "p1").length;
      const p2 = dispatches.filter((d) => d.target === "p2").length;
      sendJson(res, 200, {
        scenario: activeScenario,
        dispatches,
        dispatchesByTarget: { p1, p2 },
        gates: {
          r01_completion: {
            waiting: r01Gate.waiting,
            released: r01Gate.released,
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
  for (const timer of activeCancelTimers) clearTimeout(timer);
  activeCancelTimers.clear();
  for (const wake of r01Gate.waiters) wake();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
