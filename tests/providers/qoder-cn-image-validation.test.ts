import { beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { deflateSync } from "node:zlib";
import { createQoderAdapter } from "../../src/adapters/qoder/adapter";
import { prepareQoderCnInput } from "../../src/adapters/qoder/image-input";
import { clearQoderBinaryCache } from "../../src/adapters/qoder/profiles";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

// A complete 1x1 PNG, including IDAT and IEND, rather than a MIME-only fixture.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
const ceiling = 1024 * 1024; // OpenCodex policy, not a verified vendor maximum.
const dataUrl = (bytes: Uint8Array) => `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
const request = (imageUrl: string): OcxParsedRequest => ({
  modelId: "DeepSeek-Flash", stream: true, options: {},
  context: { messages: [{ role: "user", content: [{ type: "image", imageUrl }], timestamp: 0 }] },
});

function changedHeader(offset: number, value: number): Buffer {
  const bytes = Buffer.from(png);
  bytes[offset] = value;
  return bytes;
}

function changedDimensions(width: number, height: number): Buffer {
  const bytes = Buffer.from(png);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}

// Insert a valid ancillary tEXt chunk before IEND to exercise exact decoded sizes.
function sizedPng(size: number): Buffer {
  const text = Buffer.alloc(size - png.length - 12, 0x20);
  text.write("Note\0", 0, "ascii");
  return Buffer.concat([png.subarray(0, -12), pngChunk("tEXt", text), png.subarray(-12)]);
}

function rasterPng(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8-bit grayscale; no interlace.
  // Every scanline includes filter 0 followed by width black pixels.
  const raster = Buffer.alloc((width + 1) * height);
  return Buffer.concat([
    png.subarray(0, 8), pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raster)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

beforeEach(() => clearQoderBinaryCache());

describe("Qoder CN decoded PNG admission", () => {
  test.each([
    ["incomplete quartet", "data:image/png;base64,A"],
    ["excess padding", "data:image/png;base64,AAAA=="],
    ["missing padding", dataUrl(png).replace(/=+$/, "")],
    ["nonzero padding bits", dataUrl(png).replace(/I=$/, "J=")],
    ["interior padding", "data:image/png;base64,AA==AAAA"],
    ["invalid alphabet", "data:image/png;base64,AA-_"],
    ["whitespace", `${dataUrl(png)}\n`],
    ["encoded text", dataUrl(Buffer.from("not a PNG"))],
    ["JPEG labelled PNG", dataUrl(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]))],
    ["truncated signature", dataUrl(png.subarray(0, 7))],
    ["truncated IHDR", dataUrl(png.subarray(0, 32))],
    ["wrong first chunk", dataUrl(changedHeader(12, 0x4a))],
    ["non-ASCII IHDR alias", dataUrl(changedHeader(12, 0xc9))],
    ["wrong IHDR length", dataUrl(changedHeader(11, 12))],
    ["zero width", dataUrl(changedHeader(19, 0))],
    ["zero height", dataUrl(changedHeader(23, 0))],
    ["width beyond PNG range", dataUrl(changedHeader(16, 0x80))],
    ["height beyond PNG range", dataUrl(changedHeader(20, 0x80))],
    ["width above edge ceiling", dataUrl(changedDimensions(8193, 1))],
    ["height above edge ceiling", dataUrl(changedDimensions(1, 8193))],
    ["pixel count above ceiling", dataUrl(changedDimensions(4001, 4000))],
    ["invalid bit depth", dataUrl(changedHeader(24, 3))],
    ["invalid colour type", dataUrl(changedHeader(25, 1))],
    ["invalid compression", dataUrl(changedHeader(26, 1))],
    ["invalid filter", dataUrl(changedHeader(27, 1))],
    ["invalid interlace", dataUrl(changedHeader(28, 2))],
    ["oversized invalid raster", dataUrl(Buffer.concat([changedDimensions(9000, 10), Buffer.alloc(ceiling)]))],
    ["review's 21 MiB payload", dataUrl(sizedPng(21 * 1024 * 1024))],
  ])("rejects %s with the fixed event before discovery and stdin", async (_name, imageUrl) => {
    let discoveries = 0;
    let spawns = 0;
    const adapter = createQoderAdapter({ adapter: "qoder", baseUrl: "https://qoder.cn", apiKey: "test-pat" } as OcxProviderConfig, {
      which: () => { discoveries++; return "/bin/qoderclicn"; },
      spawn: () => { spawns++; throw new Error("invalid image reached spawn"); },
    });
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(request(imageUrl), { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
    expect(discoveries).toBe(0);
    expect(spawns).toBe(0);
    expect(events).toEqual([{
      type: "error", status: 400, errorType: "invalid_request_error", code: "unsupported_input_modality", retryable: false,
      message: "Qoder CN raw-image routing is verified only with qoderclicn 1.1.70, DeepSeek-Flash or Qwen3.8-Flash, and one base64 PNG in a single user turn on stream-json stdin. The PNG must be at most 1 MiB decoded, with each edge at most 8192 pixels and at most 16,000,000 total pixels. URL, multiple-image, tool-result and history replay surfaces remain unverified; use the vision sidecar for those inputs.",
    }]);
  });

  test("admits a real tiny PNG and the exact local decoded-size ceiling", async () => {
    for (const bytes of [png, sizedPng(ceiling), sizedPng(ceiling - 1)]) {
      const original = request(dataUrl(bytes));
      expect(await prepareQoderCnInput(original)).toBe(original);
    }
  });

  test.each([
    ["pixel ceiling", 8000, 2000],
    ["width ceiling", 8192, 1],
    ["height ceiling", 1, 8192],
  ] as const)("admits a complete PNG at the %s raster boundary", async (_name, width, height) => {
    const bytes = rasterPng(width, height);
    expect(bytes.byteLength).toBeLessThanOrEqual(ceiling);
    const original = request(dataUrl(bytes));
    expect(await prepareQoderCnInput(original)).toBe(original);
  });
});

function noisyRgbPng(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let i = 1; i <= width * 3; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[row + i] = seed >>> 24;
    }
  }
  return Buffer.concat([
    png.subarray(0, 8),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function captureStdinChild() {
  const child = new EventEmitter() as ChildProcess & { stdinData: string };
  child.stdinData = "";
  child.stdout = Readable.from([Buffer.from('{"type":"result","subtype":"success","is_error":false}\n')]);
  child.stderr = Readable.from([]);
  child.stdin = new Writable({
    write(chunk, _encoding, cb) {
      child.stdinData += chunk.toString();
      cb();
    },
  });
  child.kill = () => true;
  child.stdout.once("end", () => {
    (child as unknown as { exitCode: number }).exitCode = 0;
    child.emit("close", 0);
  });
  return child;
}

describe("Qoder CN oversized PNG auto-downscale", () => {
  test("downscales >1 MiB metadata-bloated, noisy, and oversized-dimension valid PNGs to fit CN limits", async () => {
    const oversizedMeta = sizedPng(ceiling + 1);
    expect(oversizedMeta.byteLength).toBeGreaterThan(ceiling);
    const metaReq = request(dataUrl(oversizedMeta));
    const originalUrl = (metaReq.context.messages[0]!.content as Array<{ imageUrl: string }>)[0]!.imageUrl;
    const metaChild = captureStdinChild();
    const metaAdapter = createQoderAdapter(
      { adapter: "qoder", baseUrl: "https://qoder.cn", apiKey: "test-pat" } as OcxProviderConfig,
      { which: () => "/bin/qoderclicn", spawn: () => metaChild },
    );
    const metaEvents: AdapterEvent[] = [];
    await metaAdapter.runTurn!(metaReq, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, e => metaEvents.push(e));
    expect(metaEvents.at(-1)).toMatchObject({ type: "done" });
    expect((metaReq.context.messages[0]!.content as Array<{ imageUrl: string }>)[0]!.imageUrl).toBe(originalUrl);
    const metaBlock = JSON.parse(metaChild.stdinData.trim()).message.content.find((part: { type: string }) => part.type === "image");
    expect(metaBlock?.source?.media_type).toBe("image/png");
    const metaForwarded = Buffer.from(metaBlock.source.data, "base64");
    expect(metaForwarded.byteLength).toBeLessThanOrEqual(ceiling);
    expect(metaForwarded.subarray(0, 8).equals(png.subarray(0, 8))).toBe(true);

    for (const oversized of [noisyRgbPng(700, 700), rasterPng(8500, 10), rasterPng(4200, 4000)]) {
      const child = captureStdinChild();
      const adapter = createQoderAdapter(
        { adapter: "qoder", baseUrl: "https://qoder.cn", apiKey: "test-pat" } as OcxProviderConfig,
        { which: () => "/bin/qoderclicn", spawn: () => child },
      );
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(request(dataUrl(oversized)), { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, e => events.push(e));
      expect(events.at(-1)).toMatchObject({ type: "done" });
      const imageBlock = JSON.parse(child.stdinData.trim()).message.content.find((part: { type: string }) => part.type === "image");
      const forwardedBytes = Buffer.from(imageBlock.source.data, "base64");
      expect(forwardedBytes.byteLength).toBeLessThanOrEqual(ceiling);
      const width = forwardedBytes.readUInt32BE(16);
      const height = forwardedBytes.readUInt32BE(20);
      expect(width).toBeGreaterThan(0);
      expect(height).toBeGreaterThan(0);
      expect(width).toBeLessThanOrEqual(8192);
      expect(height).toBeLessThanOrEqual(8192);
      expect(width * height).toBeLessThanOrEqual(16_000_000);
    }
  });

  test("rejects non-PNG, URL, multi-image, and historical image inputs with 400 before spawn", async () => {
    const unsupported: OcxParsedRequest[] = [
      {
        modelId: "DeepSeek-Flash",
        stream: true,
        options: {},
        context: { messages: [{ role: "user", content: [{ type: "image", imageUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==" }], timestamp: 0 }] },
      },
      request("https://example.com/pic.png"),
      {
        modelId: "DeepSeek-Flash",
        stream: true,
        options: {},
        context: { messages: [{ role: "user", content: [{ type: "image", imageUrl: dataUrl(png) }, { type: "image", imageUrl: dataUrl(png) }], timestamp: 0 }] },
      },
      {
        modelId: "DeepSeek-Flash",
        stream: true,
        options: {},
        context: {
          messages: [
            { role: "user", content: [{ type: "image", imageUrl: dataUrl(png) }], timestamp: 0 },
            { role: "assistant", content: [{ type: "text", text: "saw it" }], timestamp: 1 },
            { role: "user", content: "follow up", timestamp: 2 },
          ],
        },
      },
    ];
    for (const req of unsupported) {
      let spawns = 0;
      const adapter = createQoderAdapter(
        { adapter: "qoder", baseUrl: "https://qoder.cn", apiKey: "test-pat" } as OcxProviderConfig,
        { which: () => "/bin/qoderclicn", spawn: () => { spawns++; throw new Error("should not spawn"); } },
      );
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(req, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, e => events.push(e));
      expect(spawns).toBe(0);
      expect(events).toEqual([expect.objectContaining({
        type: "error",
        status: 400,
        errorType: "invalid_request_error",
        code: "unsupported_input_modality",
        retryable: false,
      })]);
    }
  });
});
