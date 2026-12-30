import type { SizingTier } from "./role-sizing";

export interface ModelFamily {
  /** Vendor line plus class word; ids sharing it differ only by version or route. */
  readonly series: string;
  readonly tier: SizingTier;
  /** Major version, then minor when the id carries one. */
  readonly version: readonly number[];
}

const CLASS_TIERS = new Map<string, SizingTier>([
  ["claude-haiku", "fast"],
  ["claude-sonnet", "standard"],
  ["claude-opus", "frontier"],
  ["claude-fable", "frontier"],
  ["gpt-luna", "fast"],
  ["gpt-terra", "standard"],
  ["gpt-sol", "standard"],
  ["gpt-astra", "frontier"],
  ["gemini-flash-lite", "fast"],
  ["gemini-flash", "standard"],
  ["gemini-pro", "frontier"],
]);

const VERSION = "\\d{1,2}(?:-\\d{1,2})?(?!\\d)";
/** Vendor namespace, line, version before or after the class, then dates, efforts and release labels. */
const MODEL_ID = new RegExp(
  `^(?:(?:anthropic|openai|google)-)?(claude|gpt|gemini)(?:-(${VERSION}))?-([a-z]+(?:-lite)?)(?:-(${VERSION}))?`
  + "(?:-(?:\\d+|minimal|low|medium|high|xhigh|max|preview|latest|thinking))*$",
);

export function modelFamily(model: string): ModelFamily | null {
  const id = model.slice(model.lastIndexOf("/") + 1).toLowerCase().replaceAll(".", "-");
  const match = MODEL_ID.exec(id);
  const version = match?.[2] ?? match?.[4];
  if (!match || version === undefined) return null;
  const series = `${match[1]}-${match[3]}`;
  const tier = CLASS_TIERS.get(series);
  return tier ? { series, tier, version: version.split("-").map(Number) } : null;
}

export function isOlderInFamily(model: ModelFamily, other: ModelFamily): boolean {
  if (model.series !== other.series) return false;
  const [major = 0, minor = 0] = model.version;
  const [otherMajor = 0, otherMinor = 0] = other.version;
  return major < otherMajor || (major === otherMajor && minor < otherMinor);
}
