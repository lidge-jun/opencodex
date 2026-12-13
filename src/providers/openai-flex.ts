// Exact base model IDs in the official Flex pricing table. New models do not
// inherit the winding-down program; in particular Fast or Batch is not evidence.
// https://developers.openai.com/api/docs/pricing?latest-pricing=flex
export const OPENAI_FLEX_PRICING_SOURCE = "https://developers.openai.com/api/docs/pricing?latest-pricing=flex";
// USD per million tokens (input, output, cached input). null is an unpublished rate,
// never a free token. Do not infer one by halving Standard or applying a Fast multiplier.
type Band = readonly [number, number, number | null];
type Schedule = { short: Band; long?: Band | null };
const FLEX_PRICES: Readonly<Record<string, Schedule>> = {
  "gpt-6-astra": { short: [5, 25, .5], long: [10, 37.5, 1] },
  "gpt-6.1-sol": { short: [1, 5, .05], long: [2, 7.5, .1] },
  "gpt-6.1-terra": { short: [.5, 2.5, .025], long: [1, 3.75, .05] },
  "gpt-6-sol": { short: [1, 5, .1], long: [2, 7.5, .2] },
  "gpt-6-luna": { short: [.05, .25, .005], long: [.1, .375, .01] },
  "gpt-5.6-sol": { short: [2.5, 15, .25], long: [5, 22.5, .5] },
  "gpt-5.6-terra": { short: [1, 6, .1], long: [2, 9, .2] },
  "gpt-5.6-luna": { short: [.1, .6, .01], long: [.2, .9, .02] },
  "gpt-5.5": { short: [2.5, 15, .25], long: [5, 22.5, .5] },
  "gpt-5.5-pro": { short: [15, 90, null], long: null },
  "gpt-5.4": { short: [1.25, 7.5, .13], long: [2.5, 11.25, .25] },
  "gpt-5.4-pro": { short: [15, 90, null], long: [30, 135, null] },
  "gpt-5.4-mini": { short: [.375, 2.25, .0375] }, "gpt-5.4-nano": { short: [.1, .625, .01] },
  "gpt-5.2": { short: [.875, 7, .0875] }, "gpt-5.1": { short: [.625, 5, .0625] },
  "gpt-5": { short: [.625, 5, .0625] }, "gpt-5-mini": { short: [.125, 1, .0125] },
  "gpt-5-nano": { short: [.025, .2, .0025] }, o3: { short: [1, 4, .25] },
};

export function isOfficialFlexModel(model: string): boolean {
  return Object.hasOwn(FLEX_PRICES, model);
}

export function officialFlexPrice(model: string, inputTokens: number) {
  if (!isOfficialFlexModel(model)) return null;
  const schedule = FLEX_PRICES[model]!;
  const long = schedule.long !== undefined && inputTokens > 272_000;
  const band = long ? schedule.long : schedule.short;
  return band ? { band, long } : null;
}
