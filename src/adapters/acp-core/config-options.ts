/** Shared ACP v1 session `configOptions` parsing, selector lookup, matching, and update helpers. */

export interface AcpSelectValue {
  value: string;
  name: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue: unknown;
  values: AcpSelectValue[];
}

export type AcpSelectorCategory = "model" | "thought_level" | "reasoning_effort";

export type AcpSelectorLookup =
  | { ok: true; selector: AcpConfigOption }
  | { ok: false; reason: "missing" | "ambiguous" };

export type AcpValueMatch =
  | { ok: true; value: AcpSelectValue }
  | { ok: false; reason: "none" | "ambiguous" };

const MAX_CONFIG_OPTIONS = 64;
const MAX_SELECT_VALUES = 256;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function parseFlatSelectValues(raw: unknown[]): AcpSelectValue[] | undefined {
  if (raw.length > MAX_SELECT_VALUES) return undefined;
  const out: AcpSelectValue[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || Array.isArray(entry.options) || typeof entry.value !== "string" || !entry.value) {
      return undefined;
    }
    out.push({ value: entry.value, name: typeof entry.name === "string" ? entry.name : entry.value });
  }
  return out;
}

function parseSelectValues(raw: unknown): AcpSelectValue[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_SELECT_VALUES) return undefined;
  if (!isRecord(raw[0]) || !Array.isArray(raw[0].options)) return parseFlatSelectValues(raw);
  const out: AcpSelectValue[] = [];
  for (const group of raw) {
    if (!isRecord(group) || !Array.isArray(group.options)) return undefined;
    const values = parseFlatSelectValues(group.options);
    if (!values || out.length + values.length > MAX_SELECT_VALUES) return undefined;
    out.push(...values);
  }
  return out;
}

/** Parse a `configOptions` array; returns undefined when absent or malformed. */
export function parseAcpConfigOptions(raw: unknown): AcpConfigOption[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_CONFIG_OPTIONS) return undefined;
  const out: AcpConfigOption[] = [];
  const ids = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id || ids.has(entry.id) || typeof entry.type !== "string") {
      return undefined;
    }
    ids.add(entry.id);
    const values = entry.type === "select" ? parseSelectValues(entry.options) : [];
    if (!values) return undefined;
    out.push({
      id: entry.id,
      name: typeof entry.name === "string" ? entry.name : entry.id,
      ...(typeof entry.category === "string" ? { category: entry.category } : {}),
      type: entry.type,
      currentValue: entry.currentValue,
      values,
    });
  }
  return out;
}

/** Resolve the single select option for a category, falling back to an exact id match. */
export function findAcpConfigSelector(
  state: readonly AcpConfigOption[],
  category: AcpSelectorCategory,
): AcpSelectorLookup {
  const select = state.filter(option => option.type === "select");
  const byCategory = select.filter(option => option.category === category);
  if (byCategory.length > 1) return { ok: false, reason: "ambiguous" };
  if (byCategory.length === 1) return { ok: true, selector: byCategory[0]! };
  const byId = select.filter(option => option.id === category);
  if (byId.length > 1) return { ok: false, reason: "ambiguous" };
  return byId.length === 1 ? { ok: true, selector: byId[0]! } : { ok: false, reason: "missing" };
}

/** Lower-case, trimmed, whitespace and dots collapsed to hyphens. */
export const normalizeAcpLabel = (value: string): string =>
  value.trim().toLowerCase().replace(/[\s.]+/g, "-");

/** Match wanted identifiers: exact value first, then normalized value or name. Never guesses. */
export function matchAcpSelectValue(
  values: readonly AcpSelectValue[],
  wanted: readonly string[],
): AcpValueMatch {
  const exact = values.filter(v => wanted.includes(v.value));
  if (exact.length === 1) return { ok: true, value: exact[0]! };
  if (exact.length > 1) return { ok: false, reason: "ambiguous" };
  const normalized = wanted.map(normalizeAcpLabel);
  const loose = values.filter(v =>
    normalized.includes(normalizeAcpLabel(v.value)) || normalized.includes(normalizeAcpLabel(v.name)),
  );
  if (loose.length === 1) return { ok: true, value: loose[0]! };
  return { ok: false, reason: loose.length > 1 ? "ambiguous" : "none" };
}

/** Return the advertised value currently selected, when it resolves uniquely. */
export function currentAcpSelection(selector: AcpConfigOption): AcpSelectValue | undefined {
  if (typeof selector.currentValue !== "string") return undefined;
  const matches = selector.values.filter(v => v.value === selector.currentValue);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Patch a parsed config-options list when an agent answers `{}` to `session/set_config_option`. */
export function patchAcpConfigOptionValue(
  options: readonly AcpConfigOption[],
  selectorId: string,
  value: string,
): AcpConfigOption[] {
  return options.map(opt => (opt.id === selectorId ? { ...opt, currentValue: value } : opt));
}

/** Patch a raw wire `configOptions` array when an agent answers `{}` without echoing options. */
export function patchRawAcpConfigOptionValue(
  rawOptions: unknown,
  selectorId: string,
  value: string,
): unknown {
  if (!Array.isArray(rawOptions)) return rawOptions;
  return rawOptions.map(rawOpt =>
    isRecord(rawOpt) && rawOpt.id === selectorId ? { ...rawOpt, currentValue: value } : rawOpt,
  );
}
