import { describe, expect, jest, spyOn, test } from "bun:test";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { decorateReply } from "../../src/server/responses/reply-label-output";
import { createImageGenCallRestoreRewrite } from "../../src/server/responses-image-gen-repair";
import { createResponsesItemIdPayloadRewrite } from "../../src/server/responses-item-id-repair";
import {
  composeSsePayloadRewrites,
  composeSseBlockRewrites,
  createSseBlockBuffer,
  nextSseBlock,
  replaceSseDataPayload,
  relaySseWithBlockRewrite,
  relaySseWithPayloadRewrite,
  sseDataPayload,
} from "../../src/server/sse-payload-rewrite";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { fixturePath } from "../helpers/repo-root";
import { relaySseWithFailedTail, responseWithDeferredRequestLog } from "../../src/server/relay";

function streamFromText(text: string): ReadableStream<Uint8Array> {
  const chunk = new TextEncoder().encode(text);
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        controller.close();
        return;
      }
      sent = true;
      controller.enqueue(chunk);
    },
  });
}

function streamFromTexts(texts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const text = texts[index++];
      if (text === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(text));
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

describe("SSE payload rewrite composition", () => {
  test.each(["\n", "\r\n"])("reads and replaces colonless data fields with %j lines", newline => {
    const block = ["event: update", "data", 'data: {"text":"hello"}', "data", "database: unchanged"].join(newline);
    expect(sseDataPayload(block)).toBe('\n{"text":"hello"}\n');
    expect(replaceSseDataPayload(block, '{"text":"changed"}')).toBe(
      ["event: update", 'data: {"text":"changed"}', "database: unchanged"].join(newline),
    );
    expect(sseDataPayload("data")).toBe("");
    expect(sseDataPayload("database")).toBeNull();
  });

  test("sseDataPayload handles complex multiline, colonless data, and boundary cases", () => {
    expect(sseDataPayload("")).toBeNull();
    expect(sseDataPayload("event: ping\nid: 123\n\n")).toBeNull();
    expect(sseDataPayload("data-field: ignore\ndatabase: ignore")).toBeNull();

    expect(sseDataPayload("data")).toBe("");
    expect(sseDataPayload("data\n")).toBe("");
    expect(sseDataPayload("data\r")).toBe("");
    expect(sseDataPayload("data\r\n")).toBe("");

    expect(sseDataPayload("data:")).toBe("");
    expect(sseDataPayload("data: ")).toBe("");
    expect(sseDataPayload("data:hello")).toBe("hello");
    expect(sseDataPayload("data: hello world")).toBe("hello world");
    expect(sseDataPayload("data:  spaced  ")).toBe(" spaced  ");

    expect(sseDataPayload("data: line1\ndata: line2")).toBe("line1\nline2");
    expect(sseDataPayload("data: line1\r\ndata: line2\r\n")).toBe("line1\nline2");
    expect(sseDataPayload("data\ndata: line1\ndata\ndata: line2")).toBe("\nline1\n\nline2");
    expect(sseDataPayload("event: message\r\ndata: first\r\nid: 1\r\ndata: second\r\n: comment")).toBe("first\nsecond");

    expect(sseDataPayload("event: ping\ndata: chunk")).toBe("chunk");

    expect(sseDataPayload(": comment\n: another")).toBeNull();

    expect(sseDataPayload("data: 中文😀测试")).toBe("中文😀测试");
    expect(sseDataPayload("data: 🚀✨\ndata: 🌍")).toBe("🚀✨\n🌍");

    expect(sseDataPayload("data:\thello")).toBe("\thello");

    expect(sseDataPayload("data:\ndata:\ndata:")).toBe("\n\n");
    expect(sseDataPayload("data\ndata\ndata")).toBe("\n\n");

    expect(sseDataPayload("data: chunk\r")).toBe("chunk");
    expect(sseDataPayload("data\r")).toBe("");

    expect(sseDataPayload("data-entry: 1\ndatabase: 2")).toBeNull();
    expect(sseDataPayload("date: today")).toBeNull();
  });

  test("encodes only delivered blocks and counts coalesced input in linear space", async () => {
    const text = Array.from({ length: 256 }, (_, index) => `data: ${index} 中文😀${"x".repeat(128)}\n\n`).join("");
    const upstream = streamFromText(text);
    const budget = createTestTranslatorBudget();
    const originalEncode = TextEncoder.prototype.encode;
    const originalByteLength = Buffer.byteLength;
    let encodedBytes = 0;
    let countedCodeUnits = 0;
    const encode = spyOn(TextEncoder.prototype, "encode").mockImplementation(function (this: TextEncoder, input) {
      const encoded = originalEncode.call(this, input);
      encodedBytes += encoded.byteLength;
      return encoded;
    });
    const byteLength = spyOn(Buffer, "byteLength").mockImplementation((value, encoding) => {
      if (typeof value === "string") countedCodeUnits += value.length;
      return originalByteLength(value, encoding);
    });
    try {
      expect(await readAll(relaySseWithBlockRewrite(upstream, block => [block], budget))).toBe(text);
      expect(encodedBytes).toBe(originalByteLength(text, "utf8"));
      expect(countedCodeUnits).toBeLessThanOrEqual(text.length * 3);
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally {
      encode.mockRestore();
      byteLength.mockRestore();
    }
  });

  test("does not rescan an unterminated prefix after each transport fragment", async () => {
    const fragments = Array.from({ length: 256 }, () => "x".repeat(128));
    fragments[0] = "data: " + fragments[0];
    fragments.push("\r\n\r\n");
    const originalMatch = String.prototype.match;
    const originalIndexOf = String.prototype.indexOf;
    let scannedCodeUnits = 0;
    const match = spyOn(String.prototype, "match").mockImplementation(function (this: string, regexp) {
      if (regexp instanceof RegExp && regexp.source === "\\r?\\n\\r?\\n") scannedCodeUnits += this.length;
      return originalMatch.call(this, regexp);
    });
    const indexOf = spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, search, position) {
      const found = originalIndexOf.call(this, search, position);
      if (search === "\n") scannedCodeUnits += (found < 0 ? this.length : found + 1) - (position ?? 0);
      return found;
    });
    try {
      const text = fragments.join("");
      expect(await readAll(relaySseWithBlockRewrite(streamFromTexts(fragments), block => [block], createTestTranslatorBudget()))).toBe(text);
      expect(scannedCodeUnits).toBeLessThanOrEqual(text.length * 2);
    } finally {
      match.mockRestore();
      indexOf.mockRestore();
    }
  });

  test("does not send a growing unfinished frame to the delimiter regex on each fragment", () => {
    const text = `data: ${"x".repeat(256 * 1024)}\r\n\r\n`;
    const budget = createTestTranslatorBudget();
    const buffer = createSseBlockBuffer(budget);
    const original = RegExp.prototype.exec;
    const pattern = /(?:\r\n|\r(?!\n)|\n){2}/g.source;
    let regexInputUnits = 0;
    const exec = spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, input: string) {
      if (this.source === pattern && this.global) regexInputUnits += input.length;
      return original.call(this, input);
    });
    try {
      let delivered = "";
      for (let index = 0; index < text.length; index += 512) {
        buffer.append(text.slice(index, index + 512));
        let block;
        while ((block = buffer.next())) delivered += block.block + block.delimiter;
      }
      expect(delivered).toBe(text);
      expect(regexInputUnits).toBeLessThan(text.length * 4);
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally { exec.mockRestore(); buffer.clear(); }
  });

  test("append boundary checks do not index into the growing carry on each fragment", () => {
    const text = `data: ${"x".repeat(256 * 1024)}\n\n`;
    const budget = createTestTranslatorBudget(), buffer = createSseBlockBuffer(budget);
    const original = String.prototype.charCodeAt;
    let indexedSubjectUnits = 0;
    const charCodeAt = spyOn(String.prototype, "charCodeAt").mockImplementation(function (this: string, position: number) {
      indexedSubjectUnits += this.length;
      return original.call(this, position);
    });
    try {
      let delivered = "";
      for (let index = 0; index < text.length; index += 512) {
        buffer.append(text.slice(index, index + 512));
        let block;
        while ((block = buffer.next())) delivered += block.block + block.delimiter;
      }
      expect(delivered).toBe(text);
      expect(indexedSubjectUnits).toBeLessThan(text.length * 4);
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally { charCodeAt.mockRestore(); buffer.clear(); }
  });

  test("a failed delimiter scan retains the surrogate boundary of the carry", () => {
    const budget = createTestTranslatorBudget(), buffer = createSseBlockBuffer(budget);
    buffer.append("data: \r\ud800");
    expect(buffer.next()).toBeNull();
    buffer.append("\udc00");
    expect(budget.snapshot().currentBytes).toBe(Buffer.byteLength("data: \r\ud800\udc00", "utf8"));
    buffer.clear();
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test("scan eligibility survives queued appends, compaction and clear", () => {
    const budget = createTestTranslatorBudget();
    const buffer = createSseBlockBuffer(budget);
    let reference = "";
    for (const fragments of [["data: one", "x", "\r", "\n", "\r", "\n", "tail"], ["plain", "x", "\n", "\n", "data: two\r\r", "last"], ["\ud800", "\udc00", "\n", "\n"]]) {
      for (const fragment of fragments) { buffer.append(fragment); reference += fragment; }
      for (;;) {
        const expected = nextSseBlock(reference), actual = buffer.next();
        expect(actual).toEqual(expected && {block: expected.block, delimiter: expected.delimiter});
        if (!expected) break;
        reference = expected.rest;
        buffer.compact();
      }
      expect(buffer.tail()).toBe(reference);
      expect(budget.snapshot().currentBytes).toBe(Buffer.byteLength(reference, "utf8"));
      buffer.clear(); reference = "";
      buffer.append("plain"); expect(buffer.next()).toBeNull(); buffer.clear();
    }
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test("rejects an oversized replacement before encoding or delivering it", async () => {
    const upstream = streamFromText("data: small\n\n");
    const budget = createTestTranslatorBudget({ maxTurnBytes: 64 });
    const encode = spyOn(TextEncoder.prototype, "encode");
    let disposeCalls = 0;
    const rewrite = Object.assign(() => [`data: ${"界".repeat(32)}`], {
      dispose() { disposeCalls += 1; },
    });
    try {
      await expect(readAll(relaySseWithBlockRewrite(upstream, rewrite, budget))).rejects.toMatchObject({ code: "translation_buffer_limit" });
      expect(encode).not.toHaveBeenCalled();
      expect(disposeCalls).toBe(1);
      expect(budget.snapshot()).toMatchObject({ currentBytes: 0, overflows: 1 });
    } finally {
      encode.mockRestore();
    }
  });

  test.each(["\n\n", "\r\n\r\n", "\r\n\n", "\n\r\n"])(
    "preserves delimiter %j through byte-split Unicode, drops, injection, and EOF",
    async delimiter => {
      const first = "event: keep\r\ndata: 中文😀";
      const tail = "event: tail\r\ndata: é";
      const text = `${first}${delimiter}data: drop${delimiter}data: inject${delimiter}${tail}`;
      const bytes = new TextEncoder().encode(text);
      let index = 0;
      let disposeCalls = 0;
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index === bytes.length) controller.close();
          else controller.enqueue(bytes.subarray(index, ++index));
        },
      });
      const rewrite = Object.assign((block: string) => {
        if (block === "data: drop") return [];
        if (block === "data: inject") return ["data: one", "data: two"];
        if (block === tail) return [tail, "data: end"];
        return [block];
      }, { dispose() { disposeCalls += 1; } });
      const budget = createTestTranslatorBudget();
      expect(await readAll(relaySseWithBlockRewrite(source, rewrite, budget))).toBe(
        `${first}${delimiter}data: one${delimiter}data: two${delimiter}${tail}\r\n\r\ndata: end`,
      );
      expect(budget.snapshot().currentBytes).toBe(0);
      expect(disposeCalls).toBe(1);
    },
  );

  test("offset framing preserves exact suffix and overlap accounting through compaction", () => {
    const budget = createTestTranslatorBudget();
    const buffer = createSseBlockBuffer(budget);
    let reference = "";
    let peak = 0;
    for (const fragment of ["data: 中文😀\r\n\r\ndata: é\n\npartial", "界\r", "\n", "\r", "\nlast\n\n", "\ud800", "\udc00\n\n"]) {
      const previousBytes = Buffer.byteLength(reference, "utf8");
      reference += fragment;
      peak = Math.max(peak, previousBytes + Buffer.byteLength(reference, "utf8"));
      buffer.append(fragment);
      for (;;) {
        const expected = nextSseBlock(reference);
        const beforeBytes = Buffer.byteLength(reference, "utf8");
        const actual = buffer.next();
        if (!expected) {
          expect(actual).toBeNull();
          break;
        }
        expect(actual).toEqual({ block: expected.block, delimiter: expected.delimiter });
        reference = expected.rest;
        peak = Math.max(peak, beforeBytes + Buffer.byteLength(reference, "utf8"));
        // Native Chat yields after one event; HTTP rewriting drains the whole batch.
        buffer.compact();
        expect(buffer.tail()).toBe(reference);
        expect(budget.snapshot().currentBytes).toBe(Buffer.byteLength(reference, "utf8"));
      }
      expect(buffer.tail()).toBe(reference);
      expect(budget.snapshot()).toMatchObject({
        currentBytes: Buffer.byteLength(reference, "utf8"),
        highWaterBytes: peak,
        overflows: 0,
      });
    }
    buffer.clear();
    buffer.clear();
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test.each(["append", "consume"] as const)("keeps old/new %s overlap admission atomic", operation => {
    const initial = operation === "append" ? "data: partial" : "data: first\n\ndata: second\n\n";
    const budget = createTestTranslatorBudget({ maxTurnBytes: Buffer.byteLength(initial) + 1 });
    const buffer = createSseBlockBuffer(budget);
    buffer.append(initial);
    expect(() => operation === "append" ? buffer.append("x") : buffer.next()).toThrow("buffer exceeded");
    expect(buffer.tail()).toBe(initial);
    expect(budget.snapshot()).toMatchObject({ currentBytes: Buffer.byteLength(initial), overflows: 1 });
    buffer.clear();
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test("cancel during a pending read releases partial input and disposes once", async () => {
    const waiting = Promise.withResolvers<void>();
    const bytes = new TextEncoder().encode("data: partial 中文");
    let sent = false;
    let cancelCalls = 0;
    let disposeCalls = 0;
    let rewriteCalls = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(bytes);
        } else waiting.resolve();
      },
      cancel() { cancelCalls += 1; },
    });
    const rewrite = Object.assign((block: string) => {
      rewriteCalls += 1;
      return [block];
    }, { dispose() { disposeCalls += 1; } });
    const budget = createTestTranslatorBudget();
    const reader = relaySseWithBlockRewrite(source, rewrite, budget).getReader();
    const pending = reader.read();
    await waiting.promise;
    await reader.cancel("client left");
    expect(await pending).toMatchObject({ done: true });
    expect(rewriteCalls).toBe(0);
    expect(cancelCalls).toBe(1);
    expect(disposeCalls).toBe(1);
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test.each([false, true])("cancel inside rewrite stops queued blocks and EOF rewrites (tail: %s)", async tail => {
    const text = tail ? "data: unfinished" : "data: first\n\ndata: second\n\n";
    let disposeCalls = 0;
    let rewriteCalls = 0;
    let cancellation: Promise<void> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    const rewrite = Object.assign((block: string) => {
      rewriteCalls += 1;
      cancellation = reader.cancel("cancel during rewrite");
      return [block, "data: injected"];
    }, { dispose() { disposeCalls += 1; } });
    const budget = createTestTranslatorBudget();
    const encode = spyOn(TextEncoder.prototype, "encode");
    const upstream = streamFromText(text);
    encode.mockClear();
    try {
      reader = relaySseWithBlockRewrite(upstream, rewrite, budget).getReader();
      expect(await reader.read()).toMatchObject({ done: true });
      await cancellation;
      expect(encode).not.toHaveBeenCalled();
      expect(rewriteCalls).toBe(1);
      expect(disposeCalls).toBe(1);
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally {
      encode.mockRestore();
    }
  });

  test("releases the output reservation when enqueue fails after allocation", async () => {
    const upstream = streamFromText("data: first\n\n");
    const budget = createTestTranslatorBudget();
    const originalEncode = TextEncoder.prototype.encode;
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    let cancellation: Promise<void> | undefined;
    const encode = spyOn(TextEncoder.prototype, "encode").mockImplementation(function (this: TextEncoder, text) {
      const encoded = originalEncode.call(this, text);
      // Close the downstream immediately before enqueue to exercise reservation cleanup.
      cancellation = reader.cancel("closed before enqueue");
      return encoded;
    });
    try {
      reader = relaySseWithBlockRewrite(upstream, block => [block], budget).getReader();
      expect(await reader.read()).toMatchObject({ done: true });
      await cancellation;
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally {
      encode.mockRestore();
    }
  });

  test("cancellation in one composed stage never invokes a disposed later stage", async () => {
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    let cancellation: Promise<void> | undefined;
    let laterCalls = 0;
    let disposeCalls = 0;
    const rewrite = composeSseBlockRewrites(
      block => {
        cancellation = reader.cancel("cancel during first stage");
        return [block];
      },
      Object.assign((block: string) => {
        laterCalls += 1;
        return [block];
      }, { dispose() { disposeCalls += 1; } }),
    );
    const budget = createTestTranslatorBudget();
    reader = relaySseWithBlockRewrite(streamFromText("data: event\n\n"), rewrite, budget).getReader();
    expect(await reader.read()).toMatchObject({ done: true });
    await cancellation;
    expect(laterCalls).toBe(0);
    expect(disposeCalls).toBe(1);
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test("applies image-gen restore and item-id repair in one relay pass", async () => {
    const upstream = [
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_0","role":"assistant"}}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"image_gen__imagegen","arguments":"{}"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"message","id":"msg_0","role":"assistant"},{"type":"function_call","id":"fc_1","call_id":"call_1","name":"image_gen__imagegen","arguments":"{}"}]}}\n\n',
    ].join("");

    let imageGenCalls = 0;
    let itemIdCalls = 0;
    const imageGen = createImageGenCallRestoreRewrite(
      new Map([["image_gen__imagegen", { namespace: "image_gen", name: "imagegen" }]]),
    )!;
    const itemId = createResponsesItemIdPayloadRewrite({
      message: ["msg_0"],
      repairMissingTerminalIds: true,
    });

    const composed = composeSsePayloadRewrites(
      (payload) => {
        imageGenCalls += 1;
        return imageGen(payload);
      },
      (payload) => {
        itemIdCalls += 1;
        return itemId(payload);
      },
    );

    const budget = createTestTranslatorBudget();
    const out = await readAll(relaySseWithPayloadRewrite(streamFromText(upstream), composed, budget));
    budget.dispose();
    expect(imageGenCalls).toBe(3);
    expect(itemIdCalls).toBe(3);
    expect(imageGenCalls).toBe(itemIdCalls);

    const events = out
      .trim()
      .split(/\r?\n\r?\n/)
      .map(block => block.split(/\r?\n/).find(line => line.startsWith("data:"))?.slice(5).trim())
      .filter((payload): payload is string => !!payload)
      .map(payload => JSON.parse(payload) as Record<string, unknown>);

    const messageAdded = events[0].item as Record<string, unknown>;
    expect(messageAdded.id).toMatch(/^msg_ocx_[0-9a-f]+_0$/);

    const functionAdded = events[1].item as Record<string, unknown>;
    expect(functionAdded).toMatchObject({
      name: "imagegen",
      namespace: "image_gen",
      call_id: "call_1",
    });

    const completed = events[2].response as { output: Record<string, unknown>[] };
    expect(completed.output[0].id).toBe(messageAdded.id);
    expect(completed.output[1]).toMatchObject({
      name: "imagegen",
      namespace: "image_gen",
    });
  });

  test("compose with no rewrites is identity", () => {
    expect(composeSsePayloadRewrites()('{"a":1}')).toBe('{"a":1}');
  });

  test("keeps pulling after a partial or intentionally dropped block", async () => {
    const budget = createTestTranslatorBudget();
    const upstream = streamFromTexts([
      'event: drop\ndata: {"type":"drop"',
      '}\n\nevent: keep\ndata: {"type":"keep","delta":"ok"}\n\n',
    ]);
    const rewritten = relaySseWithBlockRewrite(
      upstream,
      (block) => block.includes('"type":"drop"') ? [] : [block],
      budget,
    );

    expect(await readAll(rewritten)).toBe(
      'event: keep\ndata: {"type":"keep","delta":"ok"}\n\n',
    );
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test("unterminated rewrite accumulation closes through a typed failed tail", async () => {
    const budget = createTestTranslatorBudget({ maxTurnBytes: 64 });
    const upstream = new AbortController();
    const rewritten = relaySseWithPayloadRewrite(
      streamFromText(`data: ${"x".repeat(80)}`),
      payload => payload,
      budget,
    );

    const out = await readAll(relaySseWithFailedTail(rewritten, upstream));
    expect(out).toContain('"code":"translation_buffer_limit"');
    expect(out).toEndWith("data: [DONE]\n\n");
    expect(upstream.signal.aborted).toBe(true);
    expect(budget.snapshot().currentBytes).toBe(0);
    budget.dispose();
  });

  test.each(["resolve", "reject"] as const)(
    "surfaces a rewrite failure before tee cancellation can %s",
    async cancellationOutcome => {
      const budget = createTestTranslatorBudget({ maxTurnBytes: 64 });
      const upstream = new AbortController();
      const cancellation = Promise.withResolvers<void>();
      const cancellationError = new Error("upstream cancellation failed");
      let cancelCalls = 0;
      let disposeCalls = 0;
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: partial"));
          controller.enqueue(new TextEncoder().encode("x".repeat(80)));
        },
        cancel() {
          cancelCalls += 1;
          return cancellation.promise;
        },
      });
      const [native, inspection] = source.tee();
      const inspectionReader = inspection.getReader();
      await inspectionReader.read();
      await inspectionReader.read();
      let inspectionSettled = false;
      const pendingInspection = inspectionReader.read().then(() => { inspectionSettled = true; });
      const rewrite = Object.assign((block: string) => [block], {
        dispose() { disposeCalls += 1; },
      });
      const rewritten = relaySseWithBlockRewrite(native, rewrite, budget);
      const client = relaySseWithFailedTail(rewritten, upstream);
      const completion = readAll(client);
      let deadline: ReturnType<typeof setTimeout> | undefined;

      try {
        const out = await Promise.race([
          completion,
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error("rewrite failure waited for the inspection tee")), 1_000);
          }),
        ]);
        expect(out.match(/event: response.failed/g)).toHaveLength(1);
        expect(out).toContain('"code":"translation_buffer_limit"');
        expect(out).toEndWith("data: [DONE]\n\n");
        expect(upstream.signal.aborted).toBe(true);
        expect(inspectionSettled).toBe(false);
        expect(cancelCalls).toBe(0);
        expect(disposeCalls).toBe(1);
        expect(budget.snapshot().currentBytes).toBe(0);
        expect(budget.snapshot().overflows).toBe(1);

        // Releasing inspection settles both tee cancellation promises. A late
        // rejection must be handled by the rewriter as well as this reader.
        const siblingCancellation = inspectionReader.cancel("inspection cleanup");
        expect(cancelCalls).toBe(1);
        if (cancellationOutcome === "reject") {
          cancellation.reject(cancellationError);
          await expect(siblingCancellation).rejects.toBe(cancellationError);
        } else {
          cancellation.resolve();
          await siblingCancellation;
        }
        await pendingInspection;
        await Bun.sleep(0); // Let the runner observe any unhandled cancellation rejection.
        expect(disposeCalls).toBe(1);
      } finally {
        clearTimeout(deadline);
        const cleanup = inspectionReader.cancel().catch(() => {});
        cancellation.resolve();
        await cleanup;
        await pendingInspection;
        await completion.catch(() => {});
        inspectionReader.releaseLock();
        budget.dispose();
      }
    },
  );
});

describe("reply label stream rewrite", () => {
  type Row = Record<string, any>;
  const shapes = JSON.parse(readFileSync(fixturePath("reply-label-wire.json"), "utf8"));
  const label = "\n\n---\n\n\x60JEV Auto · GPT-6.2 Sol · 路由档位 Low\x60";
  const text = "isolated 🌒";
  const part = { type: "output_text", text };
  const reply = { type: "message", id: "m", role: "assistant", status: "completed", phase: "final_answer", content: [part] };
  const at = { item_id: "m", output_index: 0, content_index: 0 };
  const copy = { output: [reply], output_text: text };
  const classified = shapes.neutralLate[0][0];
  const replyStream = (lateEvents: Row[] = [], terminalPatch: Row = {}, finishedItem: Row = reply): Row[] => [
    { type: "response.created", response: { id: "r", model: "target", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...reply, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", ...at, delta: text },
    { type: "response.output_text.done", ...at, text },
    { type: "response.content_part.done", ...at, part },
    { type: "response.output_item.done", output_index: 0, item: finishedItem },
    ...lateEvents,
    { type: "response.completed", response: { id: "r", model: "target", status: "completed", output: [], ...terminalPatch } },
  ].map(e => structuredClone(e));
  const numbered = (rows: Row[]) => rows.map((e, sequence_number) => (e.type === "keepalive" ? e : { ...e, sequence_number }));
  const encode = (rows: Row[], nl = "\n") => rows.map(e => "event: " + e.type + nl + "data: " + JSON.stringify(e) + nl + nl).join("");
  const wire = (late: Row[] = [], done: Row = {}, closed?: Row) => encode(numbered(replyStream(late, done, closed)));
  const parse = (out: string) => out.split(/\r?\n\r?\n/).filter(f => f.includes("data: {")).map(f => JSON.parse(f.slice(f.indexOf("data: ") + 6)) as Row);
  type Options = { type?: string; model?: string | null; excluded?: string; echoes?: string[]; find?: () => string };
  let lookups = 0;
  const decorate = (body: BodyInit, { type = "text/event-stream", model = "target", excluded, echoes, find = () => label }: Options = {}) => {
    const headers = new Headers({ "content-type": type });
    if (model) headers.set("openai-model", model);
    return decorateReply(new Response(body, { headers }), () => (lookups++, find()), excluded ?? null, echoes).text();
  };
  async function labeled(raw: string, options: Options = {}, streamed = text + label) {
    const events = parse(await decorate(raw, options));
    expect(events.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("")).toBe(streamed);
    expect(events.filter(e => e.delta === label)).toHaveLength(1);
    return events;
  }
  async function original(raw: string, options: Options = {}) {
    lookups = 0;
    expect(await decorate(raw, options)).toBe(raw);
    expect(lookups).toBe(0);
  }

  test("labels the final prose reply once in JSON and in every SSE copy, across chunks, CRLF and keepalives", async () => {
    const body = { object: "response", id: "r", status: "completed", ...structuredClone(copy) };
    const labeledBody = { ...body, output_text: text + label, output: [{ ...reply, content: [{ ...part, text: text + label }] }] };
    expect(JSON.parse(await decorate(JSON.stringify(body), { type: "application/json" }))).toEqual(labeledBody);
    for (const read of [false, true]) {
      const logs: unknown[] = [];
      let pulls = 0;
      const source = new ReadableStream({ pull(c) { pulls++; c.enqueue(Buffer.from(JSON.stringify(body))); c.close(); } }, { highWaterMark: 0 });
      const logged = responseWithDeferredRequestLog(new Response(source, { headers: { "content-type": "application/json" } }),
        "r", 0, { model: "m", provider: "p" }, entry => logs.push([entry.status, entry.closeReason]));
      const out = decorateReply(logged, () => label);
      await Bun.sleep(0);
      expect(pulls).toBe(0);
      if (read) expect(JSON.parse(await out.text())).toEqual(labeledBody);
      else await out.body!.cancel("client left");
      expect(logs).toEqual([read ? [200, "non_stream"] : [499, "client_cancel"]]);
    }
    jest.useFakeTimers();
    try {
      const paused = decorateReply(new Response(wire(), { headers: { "content-type": "text/event-stream", "openai-model": "target" } }), () => label);
      const reader = paused.body!.getReader();
      const chunks = [(await reader.read()).value!];
      await new Promise(resolve => setImmediate(resolve));
      jest.advanceTimersByTime(1_000);
      for (let step = await reader.read(); !step.done; step = await reader.read()) chunks.push(step.value);
      expect(parse(Buffer.concat(chunks).toString()).filter(e => e.delta === label)).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
    const raw = Buffer.from(encode(numbered(replyStream([], copy)), "\r\n") + "data: [DONE]\r\n\r\n");
    for (const stride of [1, 2, 5, 29, 64, 8192]) {
      const chunks = new ReadableStream({ start(c) { for (let i = 0; i < raw.length; i += stride) c.enqueue(raw.subarray(i, i + stride)); c.close(); } });
      const out = await decorate(chunks);
      const events = parse(out);
      expect(events.map(e => e.sequence_number)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect([events[3]!.delta, events[4]!.text, events[5]!.part.text, events[6]!.item.content[0].text])
        .toEqual([label, text + label, text + label, text + label]);
      expect(events[7]!.response).toMatchObject({ output_text: text + label, output: [{ content: [{ text: text + label }] }] });
      expect(out.endsWith("data: [DONE]\r\n\r\n")).toBe(true);
    }
    const ping = ": opencodex keepalive\n\n";
    const frames = numbered(replyStream([], copy)).map(e => encode([e]));
    const pinged = ping + frames.join(ping) + "data: [DONE]\n\n";
    const out = await decorate(pinged);
    expect(out.split(ping)).toHaveLength(frames.length + 1);
    expect(parse(out).filter(e => e.delta === label)).toHaveLength(1);
    expect(out.endsWith("data: [DONE]\n\n")).toBe(true);
    await original(pinged.slice(0, pinged.indexOf("event: response.completed")));
    for (const model of [null, "target"]) {
      const events = await labeled(wire(), { model });
      expect(events.at(-1)!.response.output).toEqual([]);
      expect(events.map(e => e.sequence_number)).toEqual(events.map((_, i) => i));
    }
    for (const late of shapes.neutralLate) {
      const events = await labeled(wire(late));
      expect(events.slice(-1 - late.length, -1)).toMatchObject(late);
      await labeled(wire(late, copy));
    }
    for (const frame of shapes.commentFrames) await labeled(wire().replace("event: response.output_item.done", frame + "event: response.output_item.done"));
  });

  test("streams with a mismatched, failed, partial or unreviewed closing keep their bytes", async () => {
    const reorder = (from: number) => (a: Row[]) => { a.splice(5, 0, ...a.splice(from, 1)); a.forEach((e, i) => (e.sequence_number = i)); };
    for (const mutate of [
      (a: Row[]) => a.pop(), a => (a[6].response.output_text = "conflicting text"), a => (a[6].response.id = "wrong"),
      a => { a[0].stream_id = a[6].stream_id = "lane-a"; a[2].stream_id = "lane-b"; }, a => { a[0].response.model = "other"; },
      a => (a[6].response.output[0].id = "mismatch"), a => (a[6].response.output[0].content[0].text = "mismatch"),
      a => (a[5].item.phase = "commentary"), a => (a[2].item_id = "wrong"), a => (a[2].delta = "wrong"),
      a => (a[4].content_index = 1), a => (a[4].part.text = "wrong"), a => a.push(a[6]),
      a => a.unshift({ type: "response.output_item.added", item: { type: "function_call" } }),
      a => a.unshift({ type: "response.output_item.added", item: { type: {} } }),
      a => a.splice(2, 0, { type: "response.output_item.done", item: { ...reply, content: [{ ...part, text: "other" }] } }),
      a => (a[6].response.status = "incomplete"), a => (a[6].type = "response.failed"),
      a => (a[6].type = "response.cancelled"), a => (a[6].type = "error"),
      a => (a[3].response_id = "other"), a => (a[5].response_id = "other"), a => (a[6].response_id = "other"),
      a => (a[5].replayUnsafe = true), a => (a[5].requires_review = true), a => (a[4].part.flagged = true), reorder(3), reorder(4),
    ] satisfies ((a: Row[]) => unknown)[]) {
      const a = numbered(replyStream([], copy));
      mutate(a);
      await original(encode(a));
    }
    const rows = encode(numbered(replyStream([], copy)));
    for (const raw of ["data: invalid\n\n" + rows, "data: {\n", wire([], copy, { ...reply, content: [{ ...part, text: '{"json":true}' }] }),
      wire([], copy, { ...reply, content: [{ ...part, text: "  " }] }), rows + 'event: error\ndata: {"type":"error"}\n\n',
      rows.replace("event: response.output_item.done", "event: error"), "data: " + "A".repeat(4 * 1024 * 1024 + 1) + "\n\n",
      ...shapes.reviewedFrames.map((frame: string) => rows.replace("event: response.output_item.done", frame + "event: response.output_item.done"))])
      await original(raw);
    expect(await decorate(rows, { find: () => { throw Error("missing evidence"); } })).toBe(rows);
    for (const init of [{ status: 502, headers: { "content-type": "text/event-stream" } },
      { headers: { "content-type": "text/event-stream", "content-encoding": "gzip" } }, { headers: { "content-type": "text/plain" } }]) {
      const untouched = new Response(rows, init);
      expect(decorateReply(untouched, () => label) === untouched).toBe(true);
    }
    const extra = numbered(replyStream([], copy));
    extra[3].logprobs = [];
    extra[3].response_id = extra[5].response_id = "r";
    extra[5].replayUnsafe = false;
    extra[6].response.tools = Array.from({ length: 5000 }, (_, i) => ({ type: "function", name: "t" + i }));
    await labeled(encode(extra));
  });

  test("a decision against the reply keeps its bytes wherever it arrives, unreviewed notices only when they close it", async () => {
    const early = (n: Row, index = 3) => { const rows = replyStream(); rows.splice(index, 0, structuredClone(n)); return encode(numbered(rows)); };
    for (const n of shapes.againstAnywhere) { await original(wire([n])); await original(early(n)); }
    for (const n of [...shapes.againstEarly, { ...shapes.againstAnywhere[0], padding: "x".repeat(70_000) }]) await original(early(n));
    for (const n of shapes.unrelatedEarly) await labeled(early(n));
    const deep = Array.from({ length: 12 }).reduce<Row>(child => ({ child }), {});
    for (const late of [...shapes.unreviewedLate, { ...classified, metadata: { openai_chatgpt_moderation_metadata: deep } },
      { ...classified, metadata: { openai_chatgpt_moderation_metadata: { generation: { values: Array(1100).fill(0) } } } }]) await original(wire([late]));
    const split = replyStream();
    split.splice(2, 1, { type: "response.output_text.delta", ...at, delta: "isolated " }, { type: "response.output_text.done", ...at, text: "isolated " },
      shapes.againstAnywhere[0], { type: "response.output_text.delta", ...at, delta: text.slice(9) });
    await original(encode(numbered(split)));
  });
});
