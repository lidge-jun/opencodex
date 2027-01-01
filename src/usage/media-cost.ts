import { z } from "zod/v4";

// Standard USD per million tokens, https://developers.openai.com/api/docs/pricing/
// These prices describe the OpenAI API equivalent, regardless of the relay's actual bill.
const realtime = {
  "gpt-realtime-2.1": { text: [4, 0.4, 24], audio: [32, 0.4, 64], image: [5, 0.5] },
  "gpt-realtime-2.1-mini": { text: [0.6, 0.06, 2.4], audio: [10, 0.3, 20], image: [0.8, 0.08] },
} as const;
const count = z.number().int().nonnegative();
const split = z.strictObject({
  text_tokens: count.default(0), audio_tokens: count.default(0), image_tokens: count.default(0),
});
const input = split.extend({ cached_tokens: count.optional(), cached_tokens_details: split.optional() });
const totals = z.object({ input_tokens: count, output_tokens: count, total_tokens: count.optional() });
const imageUsage = totals.extend({ input_tokens_details: input, output_tokens_details: split.optional() });
const realtimeUsage = totals.extend({ input_token_details: input, output_token_details: split });
const liveUsage = z.strictObject({ durationSeconds: count, standbySeconds: count.default(0), videoSeconds: count.default(0) });

function sum(detail: z.infer<typeof split>): number {
  return detail.text_tokens + detail.audio_tokens + detail.image_tokens;
}

function validInput(usage: z.infer<typeof totals>, detail: z.infer<typeof input>) {
  const cached = detail.cached_tokens_details;
  const total = usage.input_tokens + usage.output_tokens;
  return Number.isSafeInteger(total) && (usage.total_tokens === undefined || total === usage.total_tokens)
    && sum(detail) === usage.input_tokens
    && (detail.cached_tokens === undefined || detail.cached_tokens === (cached ? sum(cached) : 0))
    && (!cached || (cached.text_tokens <= detail.text_tokens && cached.audio_tokens <= detail.audio_tokens
      && cached.image_tokens <= detail.image_tokens));
}

function charge(tokens: number, cached: number, rates: readonly [number, number, ...number[]]) {
  return (tokens - cached) * rates[0] + cached * rates[1];
}

export function estimateMediaCost(model: string, usage: unknown) {
  if (model === "gpt-live-1.2") {
    const u = liveUsage.safeParse(usage).data;
    if (!u) return;
    const activeSeconds = u.durationSeconds - u.standbySeconds;
    if (u.videoSeconds > activeSeconds) return;
    const estimatedUsd = (activeSeconds * 5 + u.standbySeconds * 2 + u.videoSeconds * 2) / 6000;
    return { model, estimatedUsd, basis: "session-only" };
  }
  if (model === "gpt-image-2.6-flare" || model === "gpt-image-2.6-sunburst") {
    const u = imageUsage.safeParse(usage).data;
    if (!u || !validInput(u, u.input_tokens_details)) return;
    const i = u.input_tokens_details, o = u.output_tokens_details;
    if (i.audio_tokens || (o && (o.text_tokens || o.audio_tokens || o.image_tokens !== u.output_tokens))) return;
    const cached = i.cached_tokens_details;
    const inputCost = charge(i.text_tokens, cached?.text_tokens ?? 0, [5, 1.25])
      + charge(i.image_tokens, cached?.image_tokens ?? 0, [8, 2]);
    return { model, estimatedUsd: (inputCost + u.output_tokens * 30) / 1e6, basis: "standard-tokens" };
  }
  if (model !== "gpt-realtime-2.1" && model !== "gpt-realtime-2.1-mini") return;
  const u = realtimeUsage.safeParse(usage).data;
  if (!u || !validInput(u, u.input_token_details)) return;
  const i = u.input_token_details, o = u.output_token_details;
  if (o.image_tokens || sum(o) !== u.output_tokens) return;
  const cached = i.cached_tokens_details;
  const rates = realtime[model];
  const inputCost = charge(i.text_tokens, cached?.text_tokens ?? 0, rates.text)
    + charge(i.audio_tokens, cached?.audio_tokens ?? 0, rates.audio)
    + charge(i.image_tokens, cached?.image_tokens ?? 0, rates.image);
  const outputCost = o.text_tokens * rates.text[2] + o.audio_tokens * rates.audio[2];
  return { model, estimatedUsd: (inputCost + outputCost) / 1e6, basis: "standard-tokens" };
}
