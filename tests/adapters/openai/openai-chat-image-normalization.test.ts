import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../../src/adapters/openai-chat";
import { createMimoFreeAdapter, resetMimoJwtCache } from "../../../src/adapters/mimo-free";
import {
  hasShrinkableOpenAIChatImages,
  normalizeOpenAIChatImages,
  OPENAI_CHAT_IMAGE_BASE64_BUDGET,
  resetOpenAIChatImageStateForTests,
  upscaledImageSize,
  upscaleUndersizedOpenAIChatImages,
} from "../../../src/adapters/openai-chat-images";
import { IMAGE_NORMALIZE_CONCURRENCY } from "../../../src/adapters/anthropic-image-normalize";
import {
  getNormalizeStatsForTests,
  resetNormalizeStateForTests,
  TIER_SPECS,
  type EncodeFn,
} from "../../../src/adapters/anthropic-image-normalize";
import { bunImageEncode, bunImageValidate } from "../../../src/adapters/anthropic-image-codec";
import { sniffImageDimensions } from "../../../src/adapters/anthropic-image-guard";
import type { OcxMessage, OcxParsedRequest, OcxProviderConfig } from "../../../src/types";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";
import { phaseTimer } from "../../helpers/phase-timing";

// Issue #4112 follow-up: chat-completions providers such as GitHub Copilot reject a body
// over roughly 5.2MB with a bare 413 and no diagnostic content. Nothing downstream of the
// adapter can shrink a built request, so inline image bytes are normalized here. Images are
// never dropped on this wire: there is no downstream guard that would re-attach them.

const provider: OcxProviderConfig = {
  adapter: "openai-chat",
  baseUrl: "https://api.githubcopilot.com",
  apiKey: "sk-test",
  authMode: "key",
};

const ONE_PX_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** A real, decodable PNG of the requested size, upscaled from a 1px source. */
async function realPngB64(width: number, height: number): Promise<string> {
  const buf = await new Bun.Image(Buffer.from(ONE_PX_PNG, "base64")).resize(width, height).png().toBuffer();
  return Buffer.from(buf).toString("base64");
}

/**
 * A flat-colour PNG compresses to almost nothing, so budget behaviour needs incompressible
 * pixels. Deterministic noise is written as an uncompressed BMP and converted, which keeps
 * the fixture in-repo and the encoded size realistic.
 *
 * Built once per size and shared, for #4997. Seven cases in this file ask for the same 1000x1000
 * noise PNG, and producing one is a million-iteration fill followed by a PNG encode of pixels that
 * are incompressible by construction. For every one of those cases that is preparation: none
 * asserts anything about how the fixture was produced, only about what the normalizer does to it.
 * Two of them overran the lane's 60s ceiling in the unsharded control while passing in the shards
 * that ran the same file, and this build sat inside the window that was being measured.
 *
 * Sharing is safe because nothing writes to the result. The normalizer mutates freshly built wire
 * objects rather than the base64 itself, and the one case that needs a truncated copy uses slice,
 * which allocates. Per-case isolation is enforced by resetNormalizeStateForTests, not by fixture
 * identity. The promise rather than the string is cached so two callers cannot both start a build.
 */
const noisyPngCache = new Map<string, Promise<string>>();
function noisyPngB64(width: number, height: number): Promise<string> {
  const key = width + "x" + height;
  const cached = noisyPngCache.get(key);
  if (cached !== undefined) return cached;
  const built = buildNoisyPngB64(width, height);
  noisyPngCache.set(key, built);
  return built;
}

async function buildNoisyPngB64(width: number, height: number): Promise<string> {
  const rowSize = width * 3 + ((4 - ((width * 3) % 4)) % 4);
  const pixelBytes = rowSize * height;
  const bmp = Buffer.alloc(54 + pixelBytes);
  bmp.write("BM", 0);
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(pixelBytes, 34);
  let seed = 0x2545f491;
  for (let y = 0; y < height; y++) {
    let offset = 54 + y * rowSize;
    for (let x = 0; x < width; x++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0;
      bmp[offset++] = seed & 0xff;
      bmp[offset++] = (seed >>> 8) & 0xff;
      bmp[offset++] = (seed >>> 16) & 0xff;
    }
  }
  const png = await new Bun.Image(bmp).png().toBuffer();
  return Buffer.from(png).toString("base64");
}

function headerOnlyPngB64(width: number, height: number, base64Length: number): string {
  const bytes = Buffer.alloc(Math.ceil(base64Length / 4) * 3);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString("base64");
}

/** BMP header claiming the given dimensions; sniffImageDimensions has no BMP branch. */
function headerOnlyBmpB64(width: number, height: number): string {
  const bytes = Buffer.alloc(54);
  bytes.write("BM", 0);
  bytes.writeUInt32LE(bytes.length, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(width, 18);
  bytes.writeInt32LE(height, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  return bytes.toString("base64");
}


/** Wrap raw base64 as a data URL, the only image form this wire normalizes. */
function dataUrl(b64: string, mediaType = "image/png"): string {
  return `data:${mediaType};base64,${b64}`;
}

interface ChatPart {
  type: string;
  text?: string;
  image_url?: { url: string };
}

interface ChatMsg {
  role: string;
  content?: string | ChatPart[];
}

/** Minimal parsed request carrying just the messages an adapter build needs. */
function parsedWith(messages: OcxMessage[]): OcxParsedRequest {
  return {
    modelId: "claude-opus-5",
    context: { messages },
    stream: false,
    options: {},
  } as unknown as OcxParsedRequest;
}

/** An already-built Chat Completions user message with one inline image, as the upscaler sees it. */
function wireImageMessage(url: string): Record<string, unknown> {
  return { role: "user", content: [{ type: "image_url", image_url: { url } }] };
}

/** A user turn holding `text` plus one image per URL, in canonical (pre-wire) form. */
function imageMessage(urls: string[], text = "what is this"): OcxMessage {
  return {
    role: "user",
    content: [
      { type: "text", text },
      ...urls.map(url => ({ type: "image" as const, imageUrl: url })),
    ],
    timestamp: 0,
  } as unknown as OcxMessage;
}

/** Read the messages back out of a built request body. */
function wireMessages(body: string): ChatMsg[] {
  return (JSON.parse(body) as { messages: ChatMsg[] }).messages;
}

/** Every image part across the given messages, flattened. */
function imageParts(messages: ChatMsg[]): ChatPart[] {
  return messages.flatMap(m => (Array.isArray(m.content) ? m.content : [])).filter(p => p.type === "image_url");
}

/** Deterministic encoder: output size is a function of the tier's max edge. */
const sizedEncoder = (sizeFor: (maxEdge: number) => number): EncodeFn =>
  (_input, spec) => Promise.resolve({
    data: "A".repeat(sizeFor(spec.maxEdge)),
    mediaType: "image/jpeg",
  });

describe("openai-chat inline image normalization", () => {
  beforeEach(() => {
    resetNormalizeStateForTests();
    resetOpenAIChatImageStateForTests();
  });

  test("a text-only turn builds synchronously and is unchanged", () => {
    const request = createOpenAIChatAdapter(provider).buildRequest(
      parsedWith([{ role: "user", content: "hello", timestamp: 0 } as unknown as OcxMessage]),
    );
    expect(request).not.toBeInstanceOf(Promise);
    const messages = wireMessages((request as { body: string }).body);
    expect(messages.at(-1)?.content).toBe("hello");
  });

  test("an image turn under the budget stays synchronous and keeps its exact bytes", async () => {
    const small = await realPngB64(8, 8);
    expect(hasShrinkableOpenAIChatImages([
      { role: "user", content: [{ type: "image_url", image_url: { url: dataUrl(small) } }] },
    ])).toBe(false);

    const request = createOpenAIChatAdapter(provider).buildRequest(parsedWith([imageMessage([dataUrl(small)])]));
    expect(request).not.toBeInstanceOf(Promise);
    const parts = imageParts(wireMessages((request as { body: string }).body));
    expect(parts).toHaveLength(1);
    expect(parts[0]?.image_url?.url).toBe(dataUrl(small));
  });

  test("an oversized turn is re-encoded through the adapter and keeps every image", async () => {
    const big = await noisyPngB64(1000, 1000);
    const urls = Array.from({ length: 4 }, () => dataUrl(big));
    expect(hasShrinkableOpenAIChatImages([
      { role: "user", content: urls.map(url => ({ type: "image_url", image_url: { url } })) },
    ])).toBe(true);

    const built = createOpenAIChatAdapter(provider).buildRequest(parsedWith([imageMessage(urls)]));
    expect(built).toBeInstanceOf(Promise);
    const { body } = await (built as Promise<{ body: string }>);
    const messages = wireMessages(body);
    const parts = imageParts(messages);

    expect(parts).toHaveLength(4);
    const total = parts.reduce((sum, p) => sum + (p.image_url?.url.split(",")[1]?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(OPENAI_CHAT_IMAGE_BASE64_BUDGET);
    for (const part of parts) expect(part.image_url?.url.startsWith("data:image/")).toBe(true);
    // The caption survives alongside the images.
    expect(JSON.stringify(messages)).toContain("what is this");
  });

  test("terminal overflow keeps images attached instead of dropping the oldest", async () => {
    // The input has to miss every tier's dimension and byte caps, otherwise processAt
    // passes it through before the injected encoder is ever consulted and the ladder is
    // never walked. A 1000x1000 noise PNG misses them; a small one does not.
    const big = await noisyPngB64(1000, 1000);
    const messages = [{
      role: "user",
      content: Array.from({ length: 6 }, () => ({
        type: "image_url",
        image_url: { url: dataUrl(big) },
      })),
    }];
    const tiersReached: number[] = [];
    // Every tier, including the floor, still exceeds the budget on its own.
    await normalizeOpenAIChatImages(messages, {
      encode: (input, spec, quality) => {
        tiersReached.push(spec.maxEdge);
        return sizedEncoder(() => OPENAI_CHAT_IMAGE_BASE64_BUDGET)(input, spec, quality);
      },
      validate: () => Promise.resolve(),
    });

    // The ladder actually ran and bottomed out at the terminal tier.
    const terminalEdge = TIER_SPECS[TIER_SPECS.length - 1]?.maxEdge;
    expect(getNormalizeStatsForTests().encodeCalls).toBeGreaterThan(0);
    expect(tiersReached).toContain(terminalEdge);

    const parts = imageParts(messages as ChatMsg[]);
    // Still over budget at the floor, and every image survives regardless.
    const total = parts.reduce((sum, p) => sum + (p.image_url?.url.split(",")[1]?.length ?? 0), 0);
    expect(total).toBeGreaterThan(OPENAI_CHAT_IMAGE_BASE64_BUDGET);
    expect(parts).toHaveLength(6);
    for (const part of parts) expect(part.image_url?.url).toContain("base64,");
  });

  test("an image processing failure preserves the original image without encoding", async () => {
    const big = await noisyPngB64(1000, 1000);
    const original = dataUrl(big);
    const parsed = parsedWith([imageMessage([original])]);
    const built = createOpenAIChatAdapter(provider).buildRequest(parsed, {
      headers: new Headers(),
      translatorBudget: createTestTranslatorBudget(),
      imageTierBias: Number.NaN,
    });
    const request = await (built as Promise<{ body: string }>);
    const parts = imageParts(wireMessages(request.body));
    expect(parts).toHaveLength(1);
    // NaN bypasses processing tiers; this exercises failed processing, not Promise rejection.
    expect(parts[0]?.image_url?.url).toBe(original);
    expect(getNormalizeStatsForTests().encodeCalls).toBe(0);
  });

  test("a highly compressed 100 megapixel image never reaches the decoder", async () => {
    const bomb = headerOnlyPngB64(10_000, 10_000, OPENAI_CHAT_IMAGE_BASE64_BUDGET + 4);
    const original = dataUrl(bomb);
    const messages = [{
      role: "user",
      content: [{ type: "image_url", image_url: { url: original } }],
    }];
    let encodeCalls = 0;
    await normalizeOpenAIChatImages(messages, {
      encode: async () => {
        encodeCalls++;
        return { data: "unexpected", mediaType: "image/jpeg" };
      },
    });
    expect(encodeCalls).toBe(0);
    expect(imageParts(messages as ChatMsg[])[0]?.image_url?.url).toBe(original);
  });

  test("an oversized image whose header cannot be sniffed is rejected by the decode metadata bound", async () => {
    // sniffImageDimensions reads only PNG/JPEG/GIF/WebP headers, so this header-only
    // BMP claiming 5000x4000 (20MPx > MAX_INPUT_PIXELS) clears the pre-decode gates
    // unsized. The bound that stops it is the metadata check inside the decode path
    // itself: bunImageValidate on the pass-through branch, bunImageEncode elsewhere.
    const bmp = headerOnlyBmpB64(5_000, 4_000);
    expect(sniffImageDimensions(bmp)).toBeNull();
    const input = Uint8Array.from(Buffer.from(bmp, "base64"));
    await expect(bunImageValidate(input)).rejects.toThrow("image dimensions exceed the safe decode limit");
    await expect(bunImageEncode(input, TIER_SPECS[0], 80)).rejects.toThrow("image dimensions exceed the safe decode limit");

    // End to end the normalizer drops it after one rejected decode attempt, and this
    // wire retains the original bytes on drop.
    const original = dataUrl(bmp, "image/bmp");
    const messages = [{
      role: "user",
      content: [{ type: "image_url", image_url: { url: original } }],
    }];
    await normalizeOpenAIChatImages(messages);
    expect(getNormalizeStatsForTests().encodeCalls).toBe(1);
    expect(imageParts(messages as ChatMsg[])[0]?.image_url?.url).toBe(original);
  });

  test("an already-cancelled oversized build does not start normalization", async () => {
    const big = headerOnlyPngB64(1000, 1000, OPENAI_CHAT_IMAGE_BASE64_BUDGET + 4);
    const controller = new AbortController();
    controller.abort(new Error("client disconnected"));
    const built = createOpenAIChatAdapter(provider).buildRequest(
      parsedWith([imageMessage([dataUrl(big)])]),
      {
        headers: new Headers(),
        translatorBudget: createTestTranslatorBudget(),
        abortSignal: controller.signal,
      },
    );
    await expect(built as Promise<unknown>).rejects.toThrow("client disconnected");
    expect(getNormalizeStatsForTests().encodeCalls).toBe(0);
  });

  test("a remote https image is left untouched", async () => {
    const messages = [{
      role: "user",
      content: [{ type: "image_url", image_url: { url: "https://example.com/cat.png" } }],
    }];
    expect(hasShrinkableOpenAIChatImages(messages)).toBe(false);
    await normalizeOpenAIChatImages(messages);
    expect(imageParts(messages as ChatMsg[])[0]?.image_url?.url).toBe("https://example.com/cat.png");
  });

  test("an image this wire cannot drop keeps counting toward the budget", async () => {
    // Instrumented for #4997: this case and imageTierBias below both overran the lane's 60s
    // ceiling in the unsharded control while passing in every shard that ran the same file. The
    // probe is the normalizer's own encode counter, so a tick can tell a contended-but-advancing
    // ladder walk apart from one that has stopped doing work.
    const timing = phaseTimer("openai-chat non-droppable", () => getNormalizeStatsForTests().encodeCalls);
    // The drop callback here is a no-op, so an undecodable image stays on the wire. The
    // shared core normally stops counting a dropped target, which is only correct when
    // the bytes actually leave. If those bytes stopped counting, the demotion loop would
    // stop early and still ship an oversized body — the exact failure this file exists
    // to prevent.
    const prepared = await timing.phase("prepare", async () => {
      const big = await noisyPngB64(1000, 1000);
      // Truncated PNG: sniffs as an image, so it reaches the ladder, but cannot decode.
      const corrupt = big.slice(0, 3_000_000);
      return { corrupt, messages: [{
        role: "user",
        content: [
          { type: "image_url", image_url: { url: dataUrl(corrupt) } },
          ...Array.from({ length: 3 }, () => ({ type: "image_url", image_url: { url: dataUrl(big) } })),
        ],
      }] };
    });

    resetNormalizeStateForTests();
    await timing.phase("execute", () => normalizeOpenAIChatImages(prepared.messages));

    const parts = imageParts(prepared.messages as ChatMsg[]);
    const total = parts.reduce((sum, p) => sum + (p.image_url?.url.split(",")[1]?.length ?? 0), 0);
    expect(parts).toHaveLength(4);
    // The undecodable image is retained, unchanged.
    expect(parts[0]?.image_url?.url).toBe(dataUrl(prepared.corrupt));
    // And the turn as a whole still lands under budget.
    expect(total).toBeLessThanOrEqual(OPENAI_CHAT_IMAGE_BASE64_BUDGET);
  });

  test("an undecodable image keeps its original url rather than being dropped", async () => {
    const corrupt = dataUrl("!!!!not-base64-image!!!!");
    const messages = [{
      role: "user",
      content: [{ type: "image_url", image_url: { url: corrupt } }],
    }];
    await normalizeOpenAIChatImages(messages, {
      encode: () => Promise.reject(new Error("undecodable")),
      validate: () => Promise.reject(new Error("undecodable")),
    });
    expect(imageParts(messages as ChatMsg[])[0]?.image_url?.url).toBe(corrupt);
  });

  test("malformed message shapes neither throw nor lose parts", async () => {
    const messages: unknown[] = [
      null,
      "not-a-message",
      { role: "user" },
      { role: "user", content: "plain text" },
      { role: "user", content: [{ type: "image_url" }, { type: "image_url", image_url: {} }] },
    ];
    const before = JSON.stringify(messages);
    expect(hasShrinkableOpenAIChatImages(messages)).toBe(false);
    await normalizeOpenAIChatImages(messages);
    expect(JSON.stringify(messages)).toBe(before);
    await normalizeOpenAIChatImages(undefined);
    await normalizeOpenAIChatImages("nonsense");
  });

  test("a delegating adapter awaits the built request instead of reading an undefined body", async () => {
    // mimo-free wraps this adapter and reads baseReq.body. When an image turn makes
    // buildRequest return a promise, a synchronous cast there yields undefined and the
    // JSON.parse of the delegated body throws.
    // mimo-free's buildRequest bootstraps a JWT over the network, so the stub below is
    // what keeps this suite hermetic. Both cache resets matter: the first stops a JWT
    // cached by an earlier test from bypassing the stub, the second stops this test's
    // synthetic token from escaping into a later one.
    const originalFetch = globalThis.fetch;
    const bootstrapUrl = "https://api.xiaomimimo.com/api/free-ai/bootstrap";
    const fetched: string[] = [];
    resetMimoJwtCache();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetched.push(url);
      if (url !== bootstrapUrl) throw new Error(`unexpected external request: ${url}`);
      return Response.json({ jwt: "test-jwt" });
    }) as typeof fetch;
    try {
      const big = await noisyPngB64(1000, 1000);
      const parsed = parsedWith([imageMessage([dataUrl(big)])]);
      const adapter = createMimoFreeAdapter({
        ...provider,
        adapter: "mimo-free",
        baseUrl: "https://api.xiaomimimo.com/api/free-ai/openai/chat",
      });
      const built = await adapter.buildRequest(parsed, {
        headers: new Headers(),
        translatorBudget: createTestTranslatorBudget(),
      });
      expect(fetched).toEqual([bootstrapUrl]);
      expect(typeof built.body).toBe("string");
      expect(imageParts(wireMessages(built.body as string))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
      resetMimoJwtCache();
    }
  });

  test("imageTierBias from incoming meta reaches the normalizer", async () => {
    const timing = phaseTimer("openai-chat imageTierBias", () => getNormalizeStatsForTests().encodeCalls);
    const big = await timing.phase("prepare", () => noisyPngB64(1000, 1000));
    const urls = Array.from({ length: 4 }, () => dataUrl(big));
    const adapter = createOpenAIChatAdapter(provider);

    const build = async (imageTierBias?: number) => {
      const built = adapter.buildRequest(parsedWith([imageMessage(urls)]), {
        headers: new Headers(),
        translatorBudget: createTestTranslatorBudget(),
        ...(imageTierBias !== undefined ? { imageTierBias } : {}),
      });
      const request = await (built as Promise<{ body: string }>);
      return imageParts(wireMessages(request.body))
        .reduce((sum, part) => sum + (part.image_url?.url.length ?? 0), 0);
    };

    // Two cold walks of the ladder over four megapixel images: this is the contract, and the
    // `execute` figure is what a disposition has to be argued against.
    // The reset stays outside the measured segment: it zeroes the encode counter the ticks read,
    // and a probe that drops to zero mid-phase reports movement that did not happen.
    resetNormalizeStateForTests();
    const biased = await timing.phase("execute-biased", () => build(3));
    resetNormalizeStateForTests();
    const unbiased = await timing.phase("execute-default", () => build());
    expect(biased).toBeLessThan(unbiased);
  });

  test("appending screenshots past the budget preserves earlier sent images byte-for-byte (#9670)", async () => {
    // Reproduce #9670: 5 distinct 672x448 screenshot-like PNGs sit under the 3.5 MiB budget (~640 KiB
    // base64 each -> ~3.2 MiB); appending screenshots 6..10 crosses the budget and must keep every
    // previously sent image (including image 1 at index 0) byte-identical across all five appends.
    const makeScreenshot = async (index: number): Promise<string> => {
      const width = 580;
      const height = 390;
      const rowSize = width * 3 + ((4 - ((width * 3) % 4)) % 4);
      const pixelBytes = rowSize * height;
      const bmp = Buffer.alloc(54 + pixelBytes);
      bmp.write("BM", 0);
      bmp.writeUInt32LE(bmp.length, 2);
      bmp.writeUInt32LE(54, 10);
      bmp.writeUInt32LE(40, 14);
      bmp.writeInt32LE(width, 18);
      bmp.writeInt32LE(height, 22);
      bmp.writeUInt16LE(1, 26);
      bmp.writeUInt16LE(24, 28);
      bmp.writeUInt32LE(pixelBytes, 34);
      let seed = (78412 + index * 7919) >>> 0;
      const base = 20 + index * 4;
      for (let y = 0; y < height; y++) {
        let offset = 54 + y * rowSize;
        for (let x = 0; x < width; x++) {
          seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0;
          bmp[offset++] = (seed & 0x0f) + base;
          bmp[offset++] = ((seed >>> 8) & 0x0f) + base;
          bmp[offset++] = ((seed >>> 16) & 0x0f) + base;
        }
      }
      const png = await new Bun.Image(bmp).png().toBuffer();
      return dataUrl(Buffer.from(png).toString("base64"));
    };

    const rawUrls = await Promise.all(Array.from({ length: 10 }, (_, index) => makeScreenshot(index)));
    const fiveTotal = rawUrls.slice(0, 5).reduce((sum, url) => sum + (url.split(",")[1]?.length ?? 0), 0);
    const sixTotal = rawUrls.slice(0, 6).reduce((sum, url) => sum + (url.split(",")[1]?.length ?? 0), 0);
    expect(fiveTotal).toBeLessThanOrEqual(OPENAI_CHAT_IMAGE_BASE64_BUDGET);
    expect(sixTotal).toBeGreaterThan(OPENAI_CHAT_IMAGE_BASE64_BUDGET);

    const adapter = createOpenAIChatAdapter(provider);
    let previousUrls: string[] = [];
    for (let count = 5; count <= 10; count++) {
      const messages = rawUrls.slice(0, count).map((url, index) => imageMessage([url], `screenshot ${index}`));
      const built = await adapter.buildRequest(parsedWith(messages));
      const sentUrls = imageParts(wireMessages(built.body)).map(part => part.image_url?.url ?? "");
      expect(sentUrls).toHaveLength(count);
      const total = sentUrls.reduce((sum, url) => sum + (url.split(",")[1]?.length ?? 0), 0);
      expect(total).toBeLessThanOrEqual(OPENAI_CHAT_IMAGE_BASE64_BUDGET);
      if (count === 5) {
        expect(sentUrls).toEqual(rawUrls.slice(0, 5));
      } else {
        // Every previously sent image (including image 1 at index 0) must stay byte-identical.
        expect(sentUrls.slice(0, previousUrls.length)).toEqual(previousUrls);
      }
      previousUrls = sentUrls;
    }
  });

  test("prefix images larger than tier-0 maxEdge stay untouched when an append crosses the budget (#9670)", async () => {
    const retinaA = dataUrl(headerOnlyPngB64(2560, 1600, 1_500_000));
    const retinaB = dataUrl(headerOnlyPngB64(2560, 1600, 1_500_000));
    const appended = dataUrl(headerOnlyPngB64(1200, 800, 1_000_000));
    const messages = [
      wireImageMessage(retinaA),
      wireImageMessage(retinaB),
      wireImageMessage(appended),
    ];
    await normalizeOpenAIChatImages(messages, {
      encode: sizedEncoder(maxEdge => (maxEdge >= 2000 ? 600_000 : 120_000)),
      validate: () => Promise.resolve(),
    });
    const sentUrls = imageParts(messages as ChatMsg[]).map(part => part.image_url?.url ?? "");
    expect(sentUrls[0]).toBe(retinaA);
    expect(sentUrls[1]).toBe(retinaB);
    expect(sentUrls[2]).not.toBe(appended);
    const total = sentUrls.reduce((sum, url) => sum + (url.split(",")[1]?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(OPENAI_CHAT_IMAGE_BASE64_BUDGET);
  });

  test("tight-headroom fallback shrinks the newest prefix image before touching image 1 (#9670)", async () => {
    // Prefix images sum to 3,660,000 bytes (only 10,016 bytes of headroom under 3.5 MiB),
    // and the appended image bottoms out at 20,000 bytes, forcing a prefix fallback.
    const img0 = dataUrl(headerOnlyPngB64(1200, 800, 1_800_000));
    const img1 = dataUrl(headerOnlyPngB64(1200, 800, 1_860_000));
    const img2 = dataUrl(headerOnlyPngB64(1200, 800, 1_000_000));
    const img3 = dataUrl(headerOnlyPngB64(1200, 800, 500_000));
    const encode: EncodeFn = (_input, spec) => Promise.resolve({
      data: "E".repeat(spec.maxEdge <= 320 ? 20_000 : spec.maxEdge <= 1024 ? 100_000 : 600_000),
      mediaType: "image/jpeg",
    });
    const validate = () => Promise.resolve();

    const turn1 = [wireImageMessage(img0), wireImageMessage(img1), wireImageMessage(img2)];
    await normalizeOpenAIChatImages(turn1, { encode, validate });
    const sent1 = imageParts(turn1 as ChatMsg[]).map(part => part.image_url?.url ?? "");
    expect(sent1[0]).toBe(img0);
    expect(sent1[1]).not.toBe(img1);
    const total1 = sent1.reduce((sum, url) => sum + (url.split(",")[1]?.length ?? 0), 0);
    expect(total1).toBeLessThanOrEqual(OPENAI_CHAT_IMAGE_BASE64_BUDGET);

    // On the next append, every image emitted on turn 1 stays byte-identical (no flip back to raw).
    const turn2 = [wireImageMessage(img0), wireImageMessage(img1), wireImageMessage(img2), wireImageMessage(img3)];
    await normalizeOpenAIChatImages(turn2, { encode, validate });
    const sent2 = imageParts(turn2 as ChatMsg[]).map(part => part.image_url?.url ?? "");
    expect(sent2.slice(0, 3)).toEqual(sent1);
    const total2 = sent2.reduce((sum, url) => sum + (url.split(",")[1]?.length ?? 0), 0);
    expect(total2).toBeLessThanOrEqual(OPENAI_CHAT_IMAGE_BASE64_BUDGET);
  });

  test("newly appended screenshot keeps tier-0 fidelity even after 7+ recorded suffix images (#9670)", async () => {
    // 1 raw prefix image (2.5 MiB) + 8 appended screenshots (1.5 MiB raw each -> 100 KiB at tier 0,
    // 50 KiB at tier 1). Turn 1 crosses 3.5 MiB; even with 7 recorded suffix images (700 KiB),
    // 470 KiB of headroom remains so the 8th appended image must still start at tier 0 (2000px)
    // rather than being inverted into tier 1 (1024px) by a reversed array.
    const prefixImg = dataUrl(headerOnlyPngB64(1200, 800, 2_500_000));
    const appended = Array.from({ length: 8 }, (_, index) =>
      dataUrl(headerOnlyPngB64(2200, 1200 + index, 1_500_000 + index * 12)));
    const seenEdgesByLength = new Map<number, number[]>();
    const encode: EncodeFn = (input, spec) => {
      const list = seenEdgesByLength.get(input.length) ?? [];
      list.push(spec.maxEdge);
      seenEdgesByLength.set(input.length, list);
      return Promise.resolve({
        data: "T".repeat(spec.maxEdge >= 2000 ? 100_000 : 50_000),
        mediaType: "image/jpeg",
      });
    };
    const validate = () => Promise.resolve();

    let previousUrls: string[] = [];
    for (let count = 1; count <= appended.length; count++) {
      const turn = [wireImageMessage(prefixImg), ...appended.slice(0, count).map(wireImageMessage)];
      await normalizeOpenAIChatImages(turn, { encode, validate });
      const sent = imageParts(turn as ChatMsg[]).map(part => part.image_url?.url ?? "");
      expect(sent[0]).toBe(prefixImg);
      if (previousUrls.length > 0) expect(sent.slice(0, previousUrls.length)).toEqual(previousUrls);
      previousUrls = sent;
    }
    const lastBytes = Buffer.from(appended.at(-1)!.split(",")[1]!, "base64").length;
    expect(seenEdgesByLength.get(lastBytes)).toEqual([TIER_SPECS[0]!.maxEdge]);
  });

  test("a duplicate image appended in suffix does not evict the earlier raw prefix occurrence (#9670)", async () => {
    const imgA = dataUrl(headerOnlyPngB64(1200, 800, 1_500_000));
    const imgB = dataUrl(headerOnlyPngB64(1200, 801, 1_500_000));
    const imgC = dataUrl(headerOnlyPngB64(1200, 802, 1_000_000));
    const encode: EncodeFn = (_input, spec) => Promise.resolve({
      data: "D".repeat(spec.maxEdge >= 2000 ? 300_000 : 80_000),
      mediaType: "image/jpeg",
    });
    const validate = () => Promise.resolve();

    // Turn 1: [imgA, imgB, imgA] -> prefix keeps [imgA#0, imgB#0] raw (3.0 MiB); suffix shrinks imgA#1.
    const turn1 = [wireImageMessage(imgA), wireImageMessage(imgB), wireImageMessage(imgA)];
    await normalizeOpenAIChatImages(turn1, { encode, validate });
    const sent1 = imageParts(turn1 as ChatMsg[]).map(part => part.image_url?.url ?? "");
    expect(sent1[0]).toBe(imgA);
    expect(sent1[1]).toBe(imgB);
    expect(sent1[2]).not.toBe(imgA);

    // Turn 2: append imgC -> imgA#0 and imgB#0 must stay raw, and imgA#1 must stay byte-identical.
    const turn2 = [wireImageMessage(imgA), wireImageMessage(imgB), wireImageMessage(imgA), wireImageMessage(imgC)];
    await normalizeOpenAIChatImages(turn2, { encode, validate });
    const sent2 = imageParts(turn2 as ChatMsg[]).map(part => part.image_url?.url ?? "");
    expect(sent2.slice(0, 3)).toEqual(sent1);
    const total2 = sent2.reduce((sum, url) => sum + (url.split(",")[1]?.length ?? 0), 0);
    expect(total2).toBeLessThanOrEqual(OPENAI_CHAT_IMAGE_BASE64_BUDGET);
  });

  test("a non-wire BMP in the leading prefix is normalized instead of staying raw (#9670)", async () => {
    const bmp = dataUrl(headerOnlyBmpB64(64, 64), "image/bmp");
    const pngA = dataUrl(headerOnlyPngB64(1200, 800, 2_000_000));
    const pngB = dataUrl(headerOnlyPngB64(1200, 801, 2_000_000));
    const messages = [wireImageMessage(bmp), wireImageMessage(pngA), wireImageMessage(pngB)];
    await normalizeOpenAIChatImages(messages, {
      encode: sizedEncoder(maxEdge => (maxEdge >= 2000 ? 300_000 : 80_000)),
      validate: () => Promise.resolve(),
    });
    const sent = imageParts(messages as ChatMsg[]).map(part => part.image_url?.url ?? "");
    expect(sent[0]).toMatch(/^data:image\/jpeg;base64,/);
    const total = sent.reduce((sum, url) => sum + (url.split(",")[1]?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(OPENAI_CHAT_IMAGE_BASE64_BUDGET);
  });

});


test("oversized image async construction preserves current JSON schema downgrade", async () => {
  resetNormalizeStateForTests();
  const big = await noisyPngB64(1000, 1000);
  const parsed = parsedWith([imageMessage([dataUrl(big)])]);
  parsed.options.textFormat = { type: "json_schema", name: "result", schema: { type: "object" } };
  const built = createOpenAIChatAdapter({ ...provider, noJsonSchemaModels: [parsed.modelId] }).buildRequest(parsed);
  expect(built instanceof Promise).toBe(true);
  const request = await built;
  expect(JSON.parse(request.body as string).response_format).toEqual({ type: "json_object" });
});

// Venice rejects a request carrying any image under 64x64 with a 400. A wide screenshot
// floored by budget normalization (320x25) then breaks every later turn of the session.
describe("openai-chat minimum image edge", () => {
  const venice: OcxProviderConfig = {
    adapter: "openai-chat",
    baseUrl: "https://api.venice.ai/api/v1",
    apiKey: "sk-test",
    authMode: "key",
  };

  test("Venice keeps the attachment when native dimensions cannot be safely enlarged", async () => {
    const original = dataUrl(ONE_PX_PNG);
    const metadata = spyOn(Bun.Image.prototype, "metadata");
    const resize = spyOn(Bun.Image.prototype, "resize").mockImplementation(() => {
      throw new Error("unexpected resize");
    });
    try {
      for (const [width, height] of [[4001, 4000], [0, 1], [1, -1], [0.5, 1], [1, Number.NaN]]) {
        metadata.mockResolvedValue({ width, height, format: "png" });
        const request = await createOpenAIChatAdapter(venice).buildRequest(parsedWith([imageMessage([original])]));
        expect(imageParts(wireMessages(request.body as string))[0]?.image_url?.url).toBe(original);
      }
      expect(resize).not.toHaveBeenCalled();
    } finally {
      resize.mockRestore();
      metadata.mockRestore();
    }
  });

  test("a Venice image below 64px is upscaled with its aspect ratio kept", async () => {
    const strip = await realPngB64(320, 25);
    const built = createOpenAIChatAdapter(venice).buildRequest(parsedWith([imageMessage([dataUrl(strip)])]));
    expect(built).toBeInstanceOf(Promise);
    const parts = imageParts(wireMessages((await (built as Promise<{ body: string }>)).body));
    expect(parts).toHaveLength(1);
    const sent = parts[0]?.image_url?.url ?? "";
    expect(sent.startsWith("data:image/png;base64,")).toBe(true);
    expect(sniffImageDimensions(sent.split(",")[1] ?? "")).toEqual({ width: 820, height: 64 });
  });

  test("a Venice image already at the minimum keeps its exact bytes", async () => {
    const ok = await realPngB64(64, 64);
    const request = createOpenAIChatAdapter(venice).buildRequest(parsedWith([imageMessage([dataUrl(ok)])]));
    expect(request).not.toBeInstanceOf(Promise);
    expect(imageParts(wireMessages((request as { body: string }).body))[0]?.image_url?.url).toBe(dataUrl(ok));
  });

  test("providers without a declared minimum keep small images unchanged", async () => {
    const strip = await realPngB64(320, 25);
    const request = createOpenAIChatAdapter(provider).buildRequest(parsedWith([imageMessage([dataUrl(strip)])]));
    expect(request).not.toBeInstanceOf(Promise);
    expect(imageParts(wireMessages((request as { body: string }).body))[0]?.image_url?.url).toBe(dataUrl(strip));
  });

  test("a cancellation during the last resize rejects instead of sending", async () => {
    const strip = await realPngB64(320, 25);
    const messages = [wireImageMessage(dataUrl(strip))];
    const controller = new AbortController();
    const upscale = async () => {
      controller.abort(new Error("client disconnected"));
      return { data: strip, mediaType: "image/png" };
    };
    await expect(upscaleUndersizedOpenAIChatImages(messages, 64, { upscale, abortSignal: controller.signal }))
      .rejects.toThrow("client disconnected");
  });

  test("concurrent upscales stay within the shared decode bound", async () => {
    const strip = await realPngB64(320, 25);
    let active = 0;
    let peak = 0;
    const upscale = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return { data: strip, mediaType: "image/png" };
    };
    const calls = Array.from({ length: IMAGE_NORMALIZE_CONCURRENCY + 3 }, () =>
      upscaleUndersizedOpenAIChatImages([wireImageMessage(dataUrl(strip))], 64, { upscale }));
    await Promise.all(calls);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(IMAGE_NORMALIZE_CONCURRENCY);
  });

  test("extreme strips clamp the long edge", () => {
    expect(upscaledImageSize(10_000, 2, 64)).toEqual({ width: 4096, height: 64 });
    expect(upscaledImageSize(64, 64, 64)).toBeNull();
  });
});
