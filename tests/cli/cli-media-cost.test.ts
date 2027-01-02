import { expect, spyOn, test } from "bun:test";
import { runMediaMcp } from "../../src/cli/media-mcp";
import { estimateMediaCost } from "../../src/usage/media-cost";

const image = { input_tokens: 50, input_tokens_details: { text_tokens: 10, image_tokens: 40 }, output_tokens: 100 };

test("the cost command emits only the estimate and never echoes rejected payloads", async () => {
  const out = spyOn(console, "log").mockImplementation(() => {});
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const args = ["cost", "--model", "gpt-image-2.6-flare", "--usage"];
    expect(await runMediaMcp([...args, JSON.stringify(image)])).toBe(0);
    expect(JSON.parse(out.mock.calls[0][0])).toEqual({ model: args[2], estimatedUsd: 0.00337, basis: "standard-tokens" });
    expect(await runMediaMcp([...args, "private data"])).toBe(1);
    expect(await runMediaMcp([...args, JSON.stringify(image), "--model", "other"])).toBe(1);
    expect(out).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(err.mock.calls)).not.toContain("private data");
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
});

const realtime = {
  input_tokens: 150, output_tokens: 30, total_tokens: 180,
  input_token_details: { text_tokens: 100, audio_tokens: 40, image_tokens: 10, cached_tokens: 35,
    cached_tokens_details: { text_tokens: 20, audio_tokens: 10, image_tokens: 5 } },
  output_token_details: { text_tokens: 10, audio_tokens: 20 },
};

test("image text and pixels have separate rates and output is charged once", () => {
  for (const model of ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]) {
    expect(estimateMediaCost(model, image)?.estimatedUsd).toBe(0.00337);
    expect(estimateMediaCost(model, { ...image, output_tokens_details: { image_tokens: 99 } })).toBeUndefined();
  }
});

test("Realtime subtracts cached subsets before applying each modality rate", () => {
  expect(estimateMediaCost("gpt-realtime-2.1", realtime)?.estimatedUsd)
    .toBeCloseTo((80*4 + 30*32 + 5*5 + 30*0.4 + 5*0.5 + 10*24 + 20*64) / 1e6, 12);
  expect(estimateMediaCost("gpt-realtime-2.1-mini", realtime)?.estimatedUsd)
    .toBeCloseTo((80*0.6 + 30*10 + 5*0.8 + 20*0.06 + 10*0.3 + 5*0.08 + 10*2.4 + 20*20) / 1e6, 12);
});

test("Live charges video only for its overlap with the session", () => {
  expect(estimateMediaCost("gpt-live-1.2", { durationSeconds: 60, standbySeconds: 30 })?.estimatedUsd).toBe(0.035);
  expect(estimateMediaCost("gpt-live-1.2", { durationSeconds: 60, standbySeconds: 60 })?.estimatedUsd).toBe(0.02);
  expect(estimateMediaCost("gpt-live-1.2", { durationSeconds: 60, standbySeconds: 30, videoSeconds: 31 })).toBeUndefined();
  expect(estimateMediaCost("gpt-live-1.2", { durationSeconds: 1, standbySeconds: 2 })).toBeUndefined();
  expect(estimateMediaCost("gpt-live-1.2", { durationSeconds: 60, videoSeconds: 30 })?.estimatedUsd).toBe(0.06);
  expect(estimateMediaCost("gpt-live-1.2", { durationSeconds: 1, videoSeconds: 2 })).toBeUndefined();
});

test("missing, inconsistent or unsupported counters stay unknown", () => {
  for (const extra of [{ input_tokens: -1 }, { total_tokens: 1 }, { input_tokens: 1.5 },
    { output_token_details: {} }, { input_token_details: { text_tokens: 150, cached_tokens: 5 } },
    { input_token_details: { text_tokens: 150, cached_tokens_details: { audio_tokens: 1 } } }]) {
    expect(estimateMediaCost("gpt-realtime-2.1", { ...realtime, ...extra })).toBeUndefined();
  }
  expect(estimateMediaCost("other", image)).toBeUndefined();
  expect(estimateMediaCost("gpt-image-2.6-flare", undefined)).toBeUndefined();
});
