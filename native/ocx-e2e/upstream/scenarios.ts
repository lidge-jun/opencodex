import type { IncomingMessage, ServerResponse } from "node:http";
import type { GateName, ScenarioId, TargetName, UpstreamDispatchRecord } from "./types";

const encoder = new TextEncoder();

export interface ScenarioContext {
  req: IncomingMessage;
  res: ServerResponse;
  record: UpstreamDispatchRecord;
  target: TargetName;
  targetAttempt: number;
  abortSignal: AbortSignal;
  waitForGate: (gate: GateName, signal: AbortSignal) => Promise<boolean>;
  markServerDestroy: () => void;
}

interface UsagePayload {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

function sseHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    ...extra,
  };
}

function requestModel(body: unknown, fallback = "synthetic-model"): string {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const candidate = (body as { model?: unknown }).model;
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return fallback;
}

function formatSseFrame(
  eventName: string | null,
  payload: unknown,
  options?: { noSpaceAfterColon?: boolean; eol?: "\n" | "\r\n" | "\r" },
): string {
  const eol = options?.eol ?? "\n";
  const sep = options?.noSpaceAfterColon ? ":" : ": ";
  const json = JSON.stringify(payload);
  if (eventName === null) {
    return `data${sep}${json}${eol}${eol}`;
  }
  return `event${sep}${eventName}${eol}data${sep}${json}${eol}${eol}`;
}

function isWritableClosed(res: ServerResponse, signal: AbortSignal): boolean {
  return signal.aborted || res.destroyed || res.writableEnded;
}

async function writeChunk(
  res: ServerResponse,
  chunk: string | Uint8Array,
  signal: AbortSignal,
): Promise<boolean> {
  if (isWritableClosed(res, signal)) return false;
  const ok = res.write(chunk);
  if (ok) return true;
  return await new Promise<boolean>((resolve) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onStop);
      res.off("error", onStop);
      signal.removeEventListener("abort", onStop);
    };
    const onDrain = () => {
      cleanup();
      resolve(!isWritableClosed(res, signal));
    };
    const onStop = () => {
      cleanup();
      resolve(false);
    };
    res.once("drain", onDrain);
    res.once("close", onStop);
    res.once("error", onStop);
    signal.addEventListener("abort", onStop, { once: true });
  });
}

async function writeEvent(
  res: ServerResponse,
  eventName: string | null,
  payload: unknown,
  signal: AbortSignal,
  options?: { noSpaceAfterColon?: boolean; eol?: "\n" | "\r\n" | "\r" },
): Promise<boolean> {
  return await writeChunk(res, formatSseFrame(eventName, payload, options), signal);
}

function beginSse(
  ctx: ScenarioContext,
  extraHeaders?: Record<string, string>,
): boolean {
  if (isWritableClosed(ctx.res, ctx.abortSignal)) return false;
  ctx.res.writeHead(200, sseHeaders(extraHeaders));
  ctx.res.flushHeaders();
  ctx.record.statusSent = 200;
  return true;
}

function finishSse(ctx: ScenarioContext): void {
  if (ctx.abortSignal.aborted || ctx.res.destroyed || ctx.res.writableEnded) return;
  ctx.record.completed = true;
  ctx.res.end();
}

async function delayAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function waitUntilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function makeMessageItem(id: string, text: string, status: "in_progress" | "completed") {
  return {
    id,
    type: "message",
    status,
    role: "assistant",
    content: status === "completed" ? [{ type: "output_text", text, annotations: [] }] : [],
  };
}

function makeFunctionCallItem(
  id: string,
  callId: string,
  name: string,
  args: string,
  status: "in_progress" | "completed",
) {
  return {
    id,
    type: "function_call",
    call_id: callId,
    name,
    arguments: args,
    status,
  };
}

async function sendSimpleTextTurn(
  ctx: ScenarioContext,
  options: {
    responseId: string;
    messageId: string;
    text: string;
    usage: UsagePayload;
    extraHeaders?: Record<string, string>;
  },
): Promise<void> {
  if (!beginSse(ctx, options.extraHeaders)) return;
  const model = requestModel(ctx.record.body);
  const { res, abortSignal } = ctx;

  if (!(await writeEvent(res, "response.created", {
    type: "response.created",
    response: { id: options.responseId, object: "response", status: "in_progress", model, output: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: makeMessageItem(options.messageId, "", "in_progress"),
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.content_part.added", {
    type: "response.content_part.added",
    item_id: options.messageId,
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_text.delta", {
    type: "response.output_text.delta",
    item_id: options.messageId,
    output_index: 0,
    content_index: 0,
    delta: options.text,
  }, abortSignal))) return;

  const doneItem = makeMessageItem(options.messageId, options.text, "completed");
  if (!(await writeEvent(res, "response.output_item.done", {
    type: "response.output_item.done",
    output_index: 0,
    item: doneItem,
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.completed", {
    type: "response.completed",
    response: {
      id: options.responseId,
      object: "response",
      status: "completed",
      model,
      output: [doneItem],
      usage: options.usage,
    },
  }, abortSignal))) return;

  finishSse(ctx);
}

async function sendPreOutputOverload(
  ctx: ScenarioContext,
  responseId: string,
): Promise<void> {
  if (!beginSse(ctx, {
    "x-ratelimit-remaining-requests": "0",
    "x-codex-primary-used-percent": "99",
  })) return;
  const model = requestModel(ctx.record.body);
  const { res, abortSignal } = ctx;

  if (!(await writeEvent(res, "codex.rate_limits", {
    type: "codex.rate_limits",
    rate_limits: {
      primary: { used_percent: 99, window_minutes: 300 },
    },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "codex.response.metadata", {
    type: "codex.response.metadata",
    headers: {
      "x-ratelimit-remaining-requests": "0",
      "x-codex-primary-used-percent": "99",
    },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.created", {
    type: "response.created",
    response: { id: responseId, object: "response", status: "in_progress", model, output: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.in_progress", {
    type: "response.in_progress",
    response: { id: responseId, object: "response", status: "in_progress", model, output: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "error", {
    type: "error",
    status: 503,
    error: {
      type: "server_error",
      code: "server_is_overloaded",
      message: "p1 overloaded",
    },
  }, abortSignal))) return;

  finishSse(ctx);
}

async function runR01(ctx: ScenarioContext): Promise<void> {
  if (ctx.target !== "p1") {
    await sendSimpleTextTurn(ctx, {
      responseId: "resp_r01_p2",
      messageId: "msg_r01_p2",
      text: "unexpected-p2",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    return;
  }

  if (!beginSse(ctx)) return;
  const model = requestModel(ctx.record.body);
  const { res, abortSignal } = ctx;

  if (!(await writeEvent(res, "response.created", {
    type: "response.created",
    response: { id: "resp_r01", object: "response", status: "in_progress", model, output: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: makeMessageItem("msg_r01", "", "in_progress"),
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.content_part.added", {
    type: "response.content_part.added",
    item_id: "msg_r01",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_text.delta", {
    type: "response.output_text.delta",
    item_id: "msg_r01",
    output_index: 0,
    content_index: 0,
    delta: "first",
  }, abortSignal))) return;

  const released = await ctx.waitForGate("r01_completion", abortSignal);
  if (!released || isWritableClosed(res, abortSignal)) return;

  if (!(await writeEvent(res, "response.output_text.delta", {
    type: "response.output_text.delta",
    item_id: "msg_r01",
    output_index: 0,
    content_index: 0,
    delta: " second",
  }, abortSignal))) return;

  const doneItem = makeMessageItem("msg_r01", "first second", "completed");
  if (!(await writeEvent(res, "response.output_item.done", {
    type: "response.output_item.done",
    output_index: 0,
    item: doneItem,
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.completed", {
    type: "response.completed",
    response: {
      id: "resp_r01",
      object: "response",
      status: "completed",
      model,
      output: [doneItem],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
  }, abortSignal))) return;

  finishSse(ctx);
}

/**
 * Splits a raw byte buffer into deterministic 2..5 byte chunks while explicitly slicing
 * the target `\r\n\r\n` delimiter as `\r | \n | \r | \n` across chunk boundaries.
 */
function buildR02Chunks(frames: Array<{ raw: string; splitCrlfDelimiter?: boolean }>): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  const sizes = [2, 3, 5, 4, 2, 3, 4, 5];
  let sizeIdx = 0;

  const pushSliced = (bytes: Uint8Array) => {
    let offset = 0;
    while (offset < bytes.length) {
      const remaining = bytes.length - offset;
      let step = sizes[sizeIdx % sizes.length]!;
      sizeIdx += 1;
      if (remaining > step && remaining - step === 1) {
        // Avoid leaving a 1-byte tail unless explicitly requested for CRLF splitting.
        step = Math.max(2, step - 1);
      }
      const end = Math.min(bytes.length, offset + step);
      chunks.push(bytes.subarray(offset, end));
      offset = end;
    }
  };

  for (const frame of frames) {
    if (frame.splitCrlfDelimiter && frame.raw.endsWith("\r\n\r\n")) {
      const body = encoder.encode(frame.raw.slice(0, -4));
      pushSliced(body);
      chunks.push(new Uint8Array([13])); // \r
      chunks.push(new Uint8Array([10])); // \n
      chunks.push(new Uint8Array([13])); // \r
      chunks.push(new Uint8Array([10])); // \n
    } else {
      pushSliced(encoder.encode(frame.raw));
    }
  }
  return chunks;
}

async function runR02(ctx: ScenarioContext): Promise<void> {
  if (ctx.target !== "p1") {
    await sendSimpleTextTurn(ctx, {
      responseId: "resp_r02_p2",
      messageId: "msg_r02_p2",
      text: "unexpected-p2",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    return;
  }

  if (!beginSse(ctx)) return;
  const model = requestModel(ctx.record.body);
  const { res, abortSignal } = ctx;

  const textMsgDone = makeMessageItem("msg_r02", "한글테스트𐐀🚀", "completed");
  const toolArgs = "{\"text\":\"한글𐐀\"}";
  const fnCallDone = makeFunctionCallItem("fc_r02_1", "call_r02_1", "utf8_tool", toolArgs, "completed");

  const frames: Array<{ raw: string; splitCrlfDelimiter?: boolean }> = [
    {
      // No space after colon (#1170) + split CRLF delimiter (\r|\n|\r|\n)
      raw: formatSseFrame("response.created", {
        type: "response.created",
        response: { id: "resp_r02", object: "response", status: "in_progress", model, output: [] },
      }, { noSpaceAfterColon: true, eol: "\r\n" }),
      splitCrlfDelimiter: true,
    },
    {
      // Lone \r line endings
      raw: formatSseFrame("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: makeMessageItem("msg_r02", "", "in_progress"),
      }, { eol: "\r" }),
    },
    {
      raw: formatSseFrame("response.content_part.added", {
        type: "response.content_part.added",
        item_id: "msg_r02",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      }, { noSpaceAfterColon: true, eol: "\n" }),
    },
    {
      // 3-byte UTF-8 Korean text + no-space data:{...} + split CRLF
      raw: formatSseFrame(null, {
        type: "response.output_text.delta",
        item_id: "msg_r02",
        output_index: 0,
        content_index: 0,
        delta: "한글테스트",
      }, { noSpaceAfterColon: true, eol: "\r\n" }),
      splitCrlfDelimiter: true,
    },
    {
      // 4-byte non-BMP UTF-8 text + lone \r
      raw: formatSseFrame("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: "msg_r02",
        output_index: 0,
        content_index: 0,
        delta: "𐐀🚀",
      }, { noSpaceAfterColon: true, eol: "\r" }),
    },
    {
      raw: formatSseFrame("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item: textMsgDone,
      }, { eol: "\r\n" }),
      splitCrlfDelimiter: true,
    },
    {
      raw: formatSseFrame("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 1,
        item: makeFunctionCallItem("fc_r02_1", "call_r02_1", "utf8_tool", "", "in_progress"),
      }, { noSpaceAfterColon: true, eol: "\r" }),
    },
    {
      raw: formatSseFrame(null, {
        type: "response.function_call_arguments.delta",
        item_id: "fc_r02_1",
        output_index: 1,
        delta: toolArgs,
      }, { noSpaceAfterColon: true, eol: "\r\n" }),
      splitCrlfDelimiter: true,
    },
    {
      raw: formatSseFrame("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 1,
        item: fnCallDone,
      }, { eol: "\n" }),
    },
    {
      raw: formatSseFrame("response.completed", {
        type: "response.completed",
        response: {
          id: "resp_r02",
          object: "response",
          status: "completed",
          model,
          output: [textMsgDone, fnCallDone],
          usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
        },
      }, { noSpaceAfterColon: true, eol: "\r\n" }),
    },
  ];

  // Keep split-CRLF and periodic 1ms yields strictly on non-terminal frames so the proxy's
  // TerminalBoundary cannot close the upstream socket between emitting `response.completed`
  // and calling `finishSse(ctx)`.
  const preTerminalChunks = buildR02Chunks(frames.slice(0, -1));
  for (let i = 0; i < preTerminalChunks.length; i += 1) {
    const chunk = preTerminalChunks[i]!;
    if (!(await writeChunk(res, chunk, abortSignal))) return;
    if (i + 1 < preTerminalChunks.length && (chunk.length === 1 || i % 16 === 0)) {
      if (!(await delayAbortable(1, abortSignal))) return;
    }
  }

  const terminalChunks = buildR02Chunks(frames.slice(-1));
  for (const chunk of terminalChunks) {
    if (isWritableClosed(res, abortSignal)) return;
    if (!res.write(chunk)) {
      if (!(await writeChunk(res, new Uint8Array(0), abortSignal))) return;
    }
  }

  finishSse(ctx);
}

async function runR03(ctx: ScenarioContext): Promise<void> {
  if (ctx.target !== "p1") {
    await sendSimpleTextTurn(ctx, {
      responseId: "resp_r03_p2",
      messageId: "msg_r03_p2",
      text: "unexpected-p2",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    return;
  }

  if (ctx.targetAttempt === 1) {
    if (!beginSse(ctx)) return;
    const model = requestModel(ctx.record.body);
    const { res, abortSignal } = ctx;
    const args = "{\"q\":\"ok\"}";
    const fnCallDone = makeFunctionCallItem("fc_r03_1", "call_r03_1", "probe", args, "completed");

    if (!(await writeEvent(res, "response.created", {
      type: "response.created",
      response: { id: "resp_r03_1", object: "response", status: "in_progress", model, output: [] },
    }, abortSignal))) return;

    if (!(await writeEvent(res, "response.output_item.added", {
      type: "response.output_item.added",
      output_index: 0,
      item: makeFunctionCallItem("fc_r03_1", "call_r03_1", "probe", "", "in_progress"),
    }, abortSignal))) return;

    if (!(await writeEvent(res, "response.function_call_arguments.delta", {
      type: "response.function_call_arguments.delta",
      item_id: "fc_r03_1",
      output_index: 0,
      delta: args,
    }, abortSignal))) return;

    if (!(await writeEvent(res, "response.output_item.done", {
      type: "response.output_item.done",
      output_index: 0,
      item: fnCallDone,
    }, abortSignal))) return;

    if (!(await writeEvent(res, "response.completed", {
      type: "response.completed",
      response: {
        id: "resp_r03_1",
        object: "response",
        status: "completed",
        model,
        output: [fnCallDone],
        usage: { input_tokens: 15, output_tokens: 7, total_tokens: 22 },
      },
    }, abortSignal))) return;

    finishSse(ctx);
    return;
  }

  await sendSimpleTextTurn(ctx, {
    responseId: "resp_r03_2",
    messageId: "msg_r03_2",
    text: "tool-resumed-ok",
    usage: { input_tokens: 25, output_tokens: 6, total_tokens: 31 },
  });
}

async function runR04(ctx: ScenarioContext): Promise<void> {
  if (ctx.target !== "p1") {
    await sendSimpleTextTurn(ctx, {
      responseId: "resp_r04_p2",
      messageId: "msg_r04_p2",
      text: "p2-fallback-should-not-run",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    return;
  }

  if (!beginSse(ctx)) return;
  const model = requestModel(ctx.record.body);
  const { res, abortSignal } = ctx;

  if (!(await writeEvent(res, "response.created", {
    type: "response.created",
    response: { id: "resp_r04", object: "response", status: "in_progress", model, output: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: makeMessageItem("msg_r04", "", "in_progress"),
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.content_part.added", {
    type: "response.content_part.added",
    item_id: "msg_r04",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_text.delta", {
    type: "response.output_text.delta",
    item_id: "msg_r04",
    output_index: 0,
    content_index: 0,
    delta: "abort-me",
  }, abortSignal))) return;

  // Hold the stream open until the client aborts or the server resets/shuts down.
  await waitUntilAborted(abortSignal);
}

async function runR05(ctx: ScenarioContext): Promise<void> {
  if (ctx.target === "p1") {
    await sendPreOutputOverload(ctx, "resp_p1");
    return;
  }

  await sendSimpleTextTurn(ctx, {
    responseId: "resp_p2",
    messageId: "msg_p2",
    text: "from-p2",
    usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
    extraHeaders: {
      "x-ratelimit-remaining-requests": "100",
    },
  });
}

async function runR06(ctx: ScenarioContext): Promise<void> {
  if (ctx.target !== "p1") {
    await sendSimpleTextTurn(ctx, {
      responseId: "resp_r06_p2",
      messageId: "msg_r06_p2",
      text: "p2-fallback-should-not-run",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    return;
  }

  if (!beginSse(ctx)) return;
  const model = requestModel(ctx.record.body);
  const { res, abortSignal } = ctx;

  if (!(await writeEvent(res, "codex.rate_limits", {
    type: "codex.rate_limits",
    rate_limits: {
      primary: { used_percent: 50, window_minutes: 300 },
    },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.created", {
    type: "response.created",
    response: { id: "resp_r06", object: "response", status: "in_progress", model, output: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.in_progress", {
    type: "response.in_progress",
    response: { id: "resp_r06", object: "response", status: "in_progress", model, output: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: makeMessageItem("msg_r06", "", "in_progress"),
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.content_part.added", {
    type: "response.content_part.added",
    item_id: "msg_r06",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_text.delta", {
    type: "response.output_text.delta",
    item_id: "msg_r06",
    output_index: 0,
    content_index: 0,
    delta: "partial",
  }, abortSignal))) return;

  if (!(await writeEvent(res, "error", {
    type: "error",
    status: 503,
    error: {
      type: "server_error",
      code: "server_is_overloaded",
      message: "post-output overload",
    },
  }, abortSignal))) return;

  finishSse(ctx);
}

async function runR07A(ctx: ScenarioContext): Promise<void> {
  if (ctx.target !== "p1") {
    await sendSimpleTextTurn(ctx, {
      responseId: "resp_r07a_p2",
      messageId: "msg_r07a_p2",
      text: "unexpected-p2",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    return;
  }

  if (!beginSse(ctx)) return;
  const model = requestModel(ctx.record.body);
  const { req, res, abortSignal } = ctx;

  if (!(await writeEvent(res, "response.created", {
    type: "response.created",
    response: { id: "resp_r07a", object: "response", status: "in_progress", model, output: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: makeMessageItem("msg_r07a", "", "in_progress"),
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.content_part.added", {
    type: "response.content_part.added",
    item_id: "msg_r07a",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_text.delta", {
    type: "response.output_text.delta",
    item_id: "msg_r07a",
    output_index: 0,
    content_index: 0,
    delta: "before-reset",
  }, abortSignal))) return;

  // Close only after the client has received this delta through the engine. A fixed delay raced the
  // engine's socket read, so a slow engine could lose "before-reset" and fail for the wrong reason.
  const released = await ctx.waitForGate("r07a_close", abortSignal);
  if (!released || isWritableClosed(res, abortSignal)) return;

  ctx.markServerDestroy();
  const socket = req.socket ?? res.socket;
  if (socket && !socket.destroyed) {
    socket.destroy();
  } else {
    res.destroy();
  }
}

async function runR07B(ctx: ScenarioContext): Promise<void> {
  if (ctx.target !== "p1") {
    await sendSimpleTextTurn(ctx, {
      responseId: "resp_r07b_p2",
      messageId: "msg_r07b_p2",
      text: "unexpected-p2",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    return;
  }

  // R07B requires an orderly TCP FIN after the truncated SSE frame, not keep-alive reuse.
  if (!beginSse(ctx, { connection: "close" })) return;
  const model = requestModel(ctx.record.body);
  const { res, abortSignal } = ctx;

  if (!(await writeEvent(res, "response.created", {
    type: "response.created",
    response: { id: "resp_r07b", object: "response", status: "in_progress", model, output: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: makeMessageItem("msg_r07b", "", "in_progress"),
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.content_part.added", {
    type: "response.content_part.added",
    item_id: "msg_r07b",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_text.delta", {
    type: "response.output_text.delta",
    item_id: "msg_r07b",
    output_index: 0,
    content_index: 0,
    delta: "before-eof",
  }, abortSignal))) return;

  // Truncated unterminated frame (no trailing blank line, no terminal event) followed by clean FIN.
  if (!(await writeChunk(
    res,
    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"trun",
    abortSignal,
  ))) return;

  finishSse(ctx);
}

async function runR07C(ctx: ScenarioContext): Promise<void> {
  if (ctx.target !== "p1") {
    await sendSimpleTextTurn(ctx, {
      responseId: "resp_r07c_p2",
      messageId: "msg_r07c_p2",
      text: "unexpected-p2",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    return;
  }

  if (!beginSse(ctx)) return;
  const model = requestModel(ctx.record.body);
  const { req, res, abortSignal } = ctx;

  if (!(await writeEvent(res, "response.created", {
    type: "response.created",
    response: { id: "resp_r07c", object: "response", status: "in_progress", model, output: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: makeMessageItem("msg_r07c", "", "in_progress"),
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.content_part.added", {
    type: "response.content_part.added",
    item_id: "msg_r07c",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  }, abortSignal))) return;

  if (!(await writeEvent(res, "response.output_text.delta", {
    type: "response.output_text.delta",
    item_id: "msg_r07c",
    output_index: 0,
    content_index: 0,
    delta: "before-rst",
  }, abortSignal))) return;

  // Inject the RST only after the client has received the pre-RST delta through the engine.
  // A fixed delay raced the engine's socket read: on macOS loopback an RST discards bytes the
  // peer has not read yet, so "before-rst" could vanish before the engine ever saw it.
  const released = await ctx.waitForGate("r07c_rst", abortSignal);
  if (!released || isWritableClosed(res, abortSignal)) return;

  const socket = req.socket ?? res.socket;
  if (!socket || socket.destroyed || typeof socket.resetAndDestroy !== "function") {
    throw new Error("R07C requires an active socket with resetAndDestroy() to inject true TCP RST");
  }
  ctx.record.rstInjected = true;
  ctx.markServerDestroy();
  socket.resetAndDestroy();
}

async function runR08(ctx: ScenarioContext): Promise<void> {
  const model = requestModel(ctx.record.body, "");
  if (ctx.target === "p1") {
    if (model === "m-fail") {
      if (isWritableClosed(ctx.res, ctx.abortSignal)) return;
      const body = JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "invalid_request",
          message: "synthetic 400",
        },
      });
      ctx.res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      ctx.record.statusSent = 400;
      ctx.record.completed = true;
      ctx.res.end(body);
      return;
    }

    if (model === "m-combo-fail") {
      await sendPreOutputOverload(ctx, `resp_r08_overload_${ctx.record.seq}`);
      return;
    }

    await sendSimpleTextTurn(ctx, {
      responseId: `resp_r08_p1_${ctx.record.seq}`,
      messageId: `msg_r08_p1_${ctx.record.seq}`,
      text: "r08-p1-ok",
      usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
    });
    return;
  }

  await sendSimpleTextTurn(ctx, {
    responseId: `resp_r08_p2_${ctx.record.seq}`,
    messageId: `msg_r08_p2_${ctx.record.seq}`,
    text: "r08-p2-ok",
    usage: { input_tokens: 200, output_tokens: 50, total_tokens: 250 },
  });
}

function sendJsonError(ctx: ScenarioContext, status: number, payload: unknown): void {
  if (isWritableClosed(ctx.res, ctx.abortSignal)) return;
  const body = JSON.stringify(payload);
  ctx.res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  ctx.record.statusSent = status;
  ctx.record.completed = true;
  ctx.res.end(body);
}

/**
 * R09 (X1 combo cooldown, combo/cd = [p1/m-r09-a, p2/m-r09-b]): p1 always fails before
 * output with HTTP 503, which the combo hops past. p2 serves, except on the turn whose
 * input carries "r09-t3", where it fails before output inside its SSE stream. As the
 * final target that stream reaches the client and still cools p2.
 */
async function runR09(ctx: ScenarioContext): Promise<void> {
  if (ctx.target === "p1") {
    sendJsonError(ctx, 503, {
      error: { type: "server_error", code: "server_is_overloaded", message: "synthetic r09 overload" },
    });
    return;
  }
  if (JSON.stringify(ctx.record.body ?? null).includes("r09-t3")) {
    await sendPreOutputOverload(ctx, `resp_r09_overload_${ctx.record.seq}`);
    return;
  }
  await sendSimpleTextTurn(ctx, {
    responseId: `resp_r09_${ctx.record.seq}`,
    messageId: `msg_r09_${ctx.record.seq}`,
    text: "r09-p2-ok",
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  });
}

/** R10 sends one ordinary p2 turn so every /api/usage range has a row to count. */
async function runR10(ctx: ScenarioContext): Promise<void> {
  await sendSimpleTextTurn(ctx, {
    responseId: `resp_r10_${ctx.record.seq}`,
    messageId: `msg_r10_${ctx.record.seq}`,
    text: "r10-p2-ok",
    usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
  });
}

export async function dispatchScenario(
  scenario: ScenarioId,
  ctx: ScenarioContext,
): Promise<void> {
  switch (scenario) {
    case "R01":
      return await runR01(ctx);
    case "R02":
      return await runR02(ctx);
    case "R03":
      return await runR03(ctx);
    case "R04":
      return await runR04(ctx);
    case "R05":
      return await runR05(ctx);
    case "R06":
      return await runR06(ctx);
    case "R07A":
      return await runR07A(ctx);
    case "R07B":
      return await runR07B(ctx);
    case "R07C":
      return await runR07C(ctx);
    case "R08":
      return await runR08(ctx);
    case "R09":
      return await runR09(ctx);
    case "R10":
      return await runR10(ctx);
  }
}
