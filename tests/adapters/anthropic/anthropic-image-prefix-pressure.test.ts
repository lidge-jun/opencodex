import { beforeEach, describe, expect, test } from "bun:test";
import { crc32, deflateSync } from "node:zlib";
import { createAnthropicAdapter } from "../../../src/adapters/anthropic";
import { providerConfigSchema } from "../../../src/config/schema/leaf-validators";
import type { OcxParsedRequest, OcxProviderConfig } from "../../../src/types";
import {
  normalizeAnthropicImages,
  resetNormalizeStateForTests,
  STABLE_IMAGE_DEMOTION_RATIO,
  type EncodeFn,
} from "../../../src/adapters/anthropic-image-normalize";
import { RECODE_MIN_BASE64_LENGTH } from "../../../src/adapters/anthropic-image-codec";
import {
  enforceAnthropicImageLimits,
  MAX_IMAGES_PER_REQUEST,
  sniffImageDimensions,
  STABLE_IMAGE_EVICTION_BLOCK,
  TOTAL_IMAGE_BASE64_BUDGET,
} from "../../../src/adapters/anthropic-image-guard";

// #7307: Anthropic caches a request prefix byte for byte. These tests append one image
// at a time to an image history at a limit and record which historical blocks change.

type Block = { type: string; text?: string; source?: { data?: string } };

function u32be(n: number): number[] { return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]; }

/** Header-only PNG with sniffable dimensions; `seed` makes each image a distinct identity. */
function fakePng(width: number, height: number, seed: number, bytes = 64): string {
  const header = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...u32be(13), 0x49, 0x48, 0x44, 0x52,
    ...u32be(width), ...u32be(height), 8, 6, 0, 0, 0];
  const buf = Buffer.alloc(Math.max(header.length + 4, bytes));
  Buffer.from(Uint8Array.from(header)).copy(buf);
  buf.writeUInt32BE(seed, header.length);
  return buf.toString("base64");
}

function messagesOf(images: string[]): unknown[] {
  return images.map(data => ({ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] }));
}

function blocksOf(messages: unknown[]): Block[] {
  return messages.map(message => (message as { content: Block[] }).content[0]);
}

/** Indices of blocks present in both renders whose bytes differ. */
function changedHistory(before: Block[], after: Block[]): number[] {
  return before.flatMap((block, index) => JSON.stringify(block) === JSON.stringify(after[index]) ? [] : [index]);
}

function liveImages(blocks: Block[]): number {
  return blocks.filter(block => block.type === "image").length;
}

describe("image count cap and prompt-cache prefix (#7307)", () => {
  const images = Array.from({ length: 141 }, (_, i) => fakePng(100, 100, i));
  const render = (count: number, stableHistory?: boolean) => {
    const messages = messagesOf(images.slice(0, count));
    enforceAnthropicImageLimits(messages, stableHistory === undefined ? undefined : { stableHistory });
    return blocksOf(messages);
  };

  test("default: every append past the cap turns the next-oldest image into text", () => {
    for (let count = 101; count < 141; count++) {
      const before = render(count);
      const after = render(count + 1);
      expect(changedHistory(before, after)).toEqual([count - MAX_IMAGES_PER_REQUEST]);
      expect(liveImages(after)).toBe(MAX_IMAGES_PER_REQUEST);
    }
  });

  test("stableHistory: history changes only when the drop count crosses a block boundary", () => {
    const changedAt: number[] = [];
    for (let count = 100; count < 141; count++) {
      const before = render(count, true);
      const after = render(count + 1, true);
      if (changedHistory(before, after).length > 0) changedAt.push(count + 1);
      expect(liveImages(after)).toBeLessThanOrEqual(MAX_IMAGES_PER_REQUEST);
      expect(liveImages(after)).toBeGreaterThan(MAX_IMAGES_PER_REQUEST - STABLE_IMAGE_EVICTION_BLOCK);
    }
    // 101 drops the first block, 121 the second; no other append rewrites history.
    expect(changedAt).toEqual([101, 101 + STABLE_IMAGE_EVICTION_BLOCK, 101 + 2 * STABLE_IMAGE_EVICTION_BLOCK]);
  });

  test("stableHistory off is identical to the default", () => {
    for (const count of [99, 100, 101, 117, 140]) expect(render(count, false)).toEqual(render(count));
  });
});

describe("aggregate byte budget and prompt-cache prefix (#7307)", () => {
  beforeEach(() => resetNormalizeStateForTests());

  // Every encode returns exactly the tier's hard cap (terminal: 100KiB), as in the
  // aggregate demotion tests in anthropic-image-normalize.test.ts.
  const capFitting: EncodeFn = (_input, spec) => {
    const size = Number.isFinite(spec.hardCap) ? spec.hardCap : 100 * 1024;
    const edge = Math.min(spec.maxEdge, 500);
    return Promise.resolve({ data: fakePng(edge, edge, spec.maxEdge, (size / 4) * 3), mediaType: "image/jpeg" });
  };
  // Distinct sources larger than every tier edge, so each image is encoded and keeps its
  // own remembered position.
  const sources = Array.from({ length: 60 }, (_, i) => fakePng(3000, 2000, 10_000 + i));

  async function appendRun(stableHistory: boolean) {
    const changedAt: number[] = [];
    const totals: number[] = [];
    let previous: Block[] | undefined;
    for (let count = 24; count <= 60; count++) {
      const messages = messagesOf(sources.slice(0, count));
      await normalizeAnthropicImages(messages, { encode: capFitting, stableHistory });
      enforceAnthropicImageLimits(messages, { stableHistory });
      const blocks = blocksOf(messages);
      totals.push(blocks.reduce((sum, block) => sum + (block.source?.data?.length ?? 0), 0));
      expect(blocks.every(block => block.type === "image")).toBe(true);
      if (previous && changedHistory(previous, blocks).length > 0) changedAt.push(count);
      previous = blocks;
    }
    return { changedAt, totals };
  }

  test("default: under byte pressure every append re-encodes an older image", async () => {
    const { changedAt, totals } = await appendRun(false);
    expect(totals.every(total => total <= TOTAL_IMAGE_BASE64_BUDGET)).toBe(true);
    expect(changedAt).toEqual(Array.from({ length: 36 }, (_, i) => 25 + i));
  });

  test("stableHistory: demoting to the lower target leaves room for later appends", async () => {
    const { changedAt, totals } = await appendRun(true);
    expect(totals.every(total => total <= TOTAL_IMAGE_BASE64_BUDGET)).toBe(true);
    // Each new image enters at the top tier (2MiB here), so the 20% headroom absorbs two
    // appends; history is rewritten only on the append that crosses the budget again. The first
    // render already demoted its full-size images to the target, so the first crossing is at 27.
    expect(changedAt).toEqual(Array.from({ length: 12 }, (_, i) => 27 + 3 * i));
    for (const count of changedAt) {
      expect(totals[count - 24]).toBeLessThanOrEqual(Math.floor(TOTAL_IMAGE_BASE64_BUDGET * STABLE_IMAGE_DEMOTION_RATIO));
    }
  });
});

describe("stableHistory: large screenshots stay full size and reach the byte budget later (#7307)", () => {
  beforeEach(() => resetNormalizeStateForTests());

  /** Real RGB PNG with faint deterministic noise: like a screenshot of a photo, poorly compressed by PNG. */
  function noisyPng(width: number, height: number, seed: number): Buffer {
    let state = seed + 1;
    const raw = Buffer.alloc(height * (1 + width * 3));
    for (let y = 0, at = 0; y < height; y++) {
      raw[at++] = 0;
      for (let x = 0; x < width; x++) {
        state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
        const base = 40 + ((x + y + seed * 16) % 160);
        raw[at++] = base + ((state >>> 16) & 7);
        raw[at++] = base + ((state >>> 20) & 7);
        raw[at++] = base + ((state >>> 24) & 7);
      }
    }
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
      return Buffer.concat([Buffer.from(u32be(data.length)), body, Buffer.from(u32be(crc32(body)))]);
    };
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", Buffer.from([...u32be(width), ...u32be(height), 8, 2, 0, 0, 0])),
      chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  }
  type Sent = { type: string; text?: string; source: { media_type: string; data: string } };
  async function emit(images: Array<[Buffer, string]>, options: Parameters<typeof normalizeAnthropicImages>[1]): Promise<Sent[]> {
    const messages = images.map(([data, media_type]) => ({ role: "user",
      content: [{ type: "image", source: { type: "base64", media_type, data: data.toString("base64") } }] }));
    await normalizeAnthropicImages(messages, options);
    return messages.map(message => message.content[0] as Sent);
  }
  const large = noisyPng(800, 600, 0);

  test("a large PNG is sent as a much smaller WebP of the same dimensions, only with the opt-in", async () => {
    const original = large.toString("base64");
    expect(original.length).toBeGreaterThan(RECODE_MIN_BASE64_LENGTH);
    const [stable] = await emit([[large, "image/png"]], { stableHistory: true });
    expect(stable!.source.media_type).toBe("image/webp");
    expect(stable!.source.data.length).toBeLessThan(original.length / 2);
    expect(sniffImageDimensions(stable!.source.data)).toEqual({ width: 800, height: 600 });
    const [plain] = await emit([[large, "image/png"]], {});
    expect(plain!.source).toMatchObject({ media_type: "image/png", data: original });
  });

  test("small PNGs and compact JPEGs keep their original bytes", async () => {
    const small = noisyPng(120, 80, 1);
    const jpeg = Buffer.from(await new Bun.Image(noisyPng(2000, 2000, 2)).jpeg({ quality: 70 }).toBuffer());
    expect(small.toString("base64").length).toBeLessThan(RECODE_MIN_BASE64_LENGTH);
    expect(jpeg.toString("base64").length).toBeGreaterThan(RECODE_MIN_BASE64_LENGTH);
    const sent = await emit([[small, "image/png"], [jpeg, "image/jpeg"]], { stableHistory: true });
    expect(sent.map(block => block.source.data)).toEqual([small.toString("base64"), jpeg.toString("base64")]);
  });

  test("a truncated large PNG still becomes the undecodable note", async () => {
    const [block] = await emit([[large.subarray(0, large.length >> 1), "image/png"]], { stableHistory: true });
    expect(block!.type).toBe("text");
  });

  test("a 413 retry sends a smaller WebP instead of the original PNG", async () => {
    // Within the 1024px step's limits (1024px, 512 KiB) the original PNG would pass through again.
    const image = noisyPng(460, 300, 3);
    expect(image.toString("base64").length).toBeGreaterThan(RECODE_MIN_BASE64_LENGTH);
    expect(image.toString("base64").length).toBeLessThan(512 * 1024);
    const [first] = await emit([[image, "image/png"]], { stableHistory: true });
    const [retry] = await emit([[image, "image/png"]], { stableHistory: true, tierBias: 1 });
    expect(retry!.source.media_type).toBe("image/webp");
    expect(retry!.source.data.length).toBeLessThan(first!.source.data.length);
  });

  test("a provider without the opt-in keeps its age tiers after another provider sent the same images", async () => {
    const images = Array.from({ length: 8 }, (_, i): [Buffer, string] => [noisyPng(1100, 60, 30 + i), "image/png"]);
    const alone = await emit(images, {});
    resetNormalizeStateForTests();
    const stable = await emit(images, { stableHistory: true });
    expect(sniffImageDimensions(stable[0]!.source.data)?.width).toBe(1100);
    expect(await emit(images, {})).toEqual(alone);
    expect(await emit(images, { stableHistory: true })).toEqual(stable);
  });

  test("a proxy restart re-emits the same bytes and age does not shrink any image", async () => {
    const images = Array.from({ length: 10 }, (_, i): [Buffer, string] => [noisyPng(1100, 300, 10 + i), "image/png"]);
    const grown: Sent[][] = [];
    for (let count = 1; count <= images.length; count++) grown.push(await emit(images.slice(0, count), { stableHistory: true }));
    resetNormalizeStateForTests();
    const cold = await emit(images, { stableHistory: true });
    expect(cold).toEqual(grown.at(-1)!);
    expect(cold.map(block => sniffImageDimensions(block.source.data)?.width)).toEqual(Array(10).fill(1100));
    resetNormalizeStateForTests();
    const aged = await emit(images, {});
    expect(sniffImageDimensions(aged[0]!.source.data)?.width).toBe(1024);
  });
});

describe("anthropicStableImageHistory provider opt-in (#7307)", () => {
  beforeEach(() => resetNormalizeStateForTests());

  const ONE_PX_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const base = { adapter: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "sk-test-not-real" };

  async function wireBlocks(provider: OcxProviderConfig, count: number): Promise<Block[]> {
    const parsed = {
      modelId: "claude-fable-5",
      stream: false,
      options: {},
      context: { messages: [{
        role: "user",
        content: Array.from({ length: count }, () => ({ type: "image", imageUrl: "data:image/png;base64," + ONE_PX_PNG, detail: "high" })),
        timestamp: 0,
      }] },
    } as unknown as OcxParsedRequest;
    const built = await createAnthropicAdapter(provider).buildRequest(parsed, { headers: new Headers() });
    const body = JSON.parse(built.body as string) as { messages: Array<{ content: Block[] }> };
    return body.messages[0].content;
  }

  test("the adapter applies the opt-in and leaves the default unchanged", async () => {
    const plain = base as OcxProviderConfig;
    expect(changedHistory(await wireBlocks(plain, 101), await wireBlocks(plain, 102))).toEqual([1]);
    const stable = { ...base, anthropicStableImageHistory: true } as OcxProviderConfig;
    const before = await wireBlocks(stable, 101);
    expect(changedHistory(before, await wireBlocks(stable, 102))).toEqual([]);
    expect(liveImages(before)).toBe(101 - STABLE_IMAGE_EVICTION_BLOCK);
  });

  test("config accepts a boolean and rejects other values", () => {
    expect(providerConfigSchema.safeParse({ ...base, anthropicStableImageHistory: true }).success).toBe(true);
    expect(providerConfigSchema.safeParse({ ...base, anthropicStableImageHistory: false }).success).toBe(true);
    expect(providerConfigSchema.safeParse({ ...base, anthropicStableImageHistory: "true" }).success).toBe(false);
  });
});
