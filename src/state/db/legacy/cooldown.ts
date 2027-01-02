import { apiKeyCooldownGeneration } from "../../../providers/api-key-cooldowns";
import { parseJsonStore } from "../../format-guard";
import {
  extractExtraFields,
  isForbiddenPropertyKey,
  isPlainObject,
  mergeExtraFields,
  normalizeDeadlineMs,
  normalizeNonNegativeInt,
  nullProtoRecord,
} from "../dao/doc-codec";

export const COMBO_EXHAUSTION_ONLY_MARKER_PREFIX = "\0ocx-exhaustion-only\0";
const KEY_GENERATION_FINGERPRINT_RE = /^[a-f0-9]{16,64}$/;
const API_KEY_TOP_KEYS = new Set(["version", "rows", "epochs", "allEpoch"]);
const API_KEY_ROW_KEYS = new Set([
  "provider",
  "keyId",
  "generation",
  "cooldownUntil",
  "quotaSpentUntil",
  "epoch",
  "allEpoch",
]);
const COMBO_ROW_KEYS = new Set(["cooldownUntil", "status", "quotaExhausted", "exhaustionOnly"]);

export interface ApiKeyCooldownDaoRow {
  readonly provider: string;
  readonly keyId: string;
  readonly generation: string;
  readonly cooldownUntil: number;
  readonly quotaSpentUntil?: number;
  readonly epoch: number;
  readonly allEpoch: number;
  readonly extraJson?: Record<string, unknown>;
}

export interface ApiKeyCooldownLegacyState {
  readonly rows: readonly ApiKeyCooldownDaoRow[];
  readonly epochs: Record<string, number>;
  readonly allEpoch: number;
  readonly extraJson?: Record<string, unknown>;
}

export interface ComboCooldownDaoRow {
  readonly key: string;
  readonly cooldownUntil: number;
  readonly status?: number;
  readonly quotaExhausted?: true;
  readonly exhaustionOnly?: true;
  readonly extraJson?: Record<string, unknown>;
}

export function isValidApiKeyGenerationFingerprint(value: unknown): value is string {
  return typeof value === "string" && KEY_GENERATION_FINGERPRINT_RE.test(value);
}

export function computeApiKeyCooldownGeneration(
  provider: string,
  keyId: string,
  credential: string,
): string {
  return apiKeyCooldownGeneration(provider, keyId, credential);
}

function normalizeOptionalQuotaSpent(
  rawValue: unknown,
  cooldownUntil: number,
): number | undefined {
  if (typeof rawValue !== "number" || !Number.isFinite(rawValue) || rawValue <= 0) return undefined;
  const ceiled = normalizeDeadlineMs(rawValue, "quotaSpentUntil");
  const clamped = Math.min(ceiled, cooldownUntil);
  return clamped > 0 ? clamped : undefined;
}

function parseLegacyApiKeyRow(raw: unknown): ApiKeyCooldownDaoRow | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.provider !== "string"
    || !raw.provider
    || isForbiddenPropertyKey(raw.provider)
    || typeof raw.keyId !== "string"
    || !raw.keyId
    || !isValidApiKeyGenerationFingerprint(raw.generation)
  ) {
    return null;
  }
  if (typeof raw.cooldownUntil !== "number" || !Number.isFinite(raw.cooldownUntil) || raw.cooldownUntil < 0) {
    return null;
  }
  if (
    typeof raw.epoch !== "number"
    || !Number.isSafeInteger(raw.epoch)
    || raw.epoch < 0
    || typeof raw.allEpoch !== "number"
    || !Number.isSafeInteger(raw.allEpoch)
    || raw.allEpoch < 0
  ) {
    return null;
  }
  const cooldownUntil = normalizeDeadlineMs(raw.cooldownUntil, "cooldownUntil");
  const quotaSpentUntil = normalizeOptionalQuotaSpent(raw.quotaSpentUntil, cooldownUntil);
  const extraJson = extractExtraFields(raw, API_KEY_ROW_KEYS);
  return {
    provider: raw.provider,
    keyId: raw.keyId,
    generation: raw.generation,
    cooldownUntil,
    ...(quotaSpentUntil !== undefined ? { quotaSpentUntil } : {}),
    epoch: raw.epoch,
    allEpoch: raw.allEpoch,
    ...(extraJson ? { extraJson } : {}),
  };
}

export function decodeLegacyApiKeyCooldowns(rawJson: string): ApiKeyCooldownLegacyState {
  const empty: ApiKeyCooldownLegacyState = { rows: [], epochs: nullProtoRecord<number>(), allEpoch: 0 };
  const parsed = parseJsonStore("api-key-cooldowns", rawJson);
  if (!isPlainObject(parsed) || parsed.version !== 1) return empty;
  const allEpoch =
    typeof parsed.allEpoch === "number" && Number.isSafeInteger(parsed.allEpoch) && parsed.allEpoch >= 0
      ? parsed.allEpoch
      : 0;
  const epochs = nullProtoRecord<number>();
  if (isPlainObject(parsed.epochs)) {
    for (const [provider, value] of Object.entries(parsed.epochs)) {
      if (isForbiddenPropertyKey(provider)) continue;
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        epochs[provider] = value;
      }
    }
  }
  const rows: ApiKeyCooldownDaoRow[] = [];
  if (Array.isArray(parsed.rows)) {
    for (const item of parsed.rows) {
      const row = parseLegacyApiKeyRow(item);
      if (row) rows.push(row);
    }
  }
  const extraJson = extractExtraFields(parsed, API_KEY_TOP_KEYS);
  return {
    rows,
    epochs,
    allEpoch,
    ...(extraJson ? { extraJson } : {}),
  };
}

export function encodeLegacyApiKeyCooldowns(state: ApiKeyCooldownLegacyState): string {
  const allEpoch = normalizeNonNegativeInt(state.allEpoch, "allEpoch");
  const epochs = nullProtoRecord<number>();
  for (const [provider, value] of Object.entries(state.epochs)) {
    if (isForbiddenPropertyKey(provider)) continue;
    epochs[provider] = normalizeNonNegativeInt(value, `epochs.${provider}`);
  }
  const rows = state.rows.map(row => {
    if (!isValidApiKeyGenerationFingerprint(row.generation)) {
      throw new RangeError("api-key cooldown row must carry a key-generation fingerprint");
    }
    const cooldownUntil = normalizeDeadlineMs(row.cooldownUntil, "cooldownUntil");
    const quotaSpentUntil = normalizeOptionalQuotaSpent(row.quotaSpentUntil, cooldownUntil);
    return mergeExtraFields(
      {
        provider: row.provider,
        keyId: row.keyId,
        generation: row.generation,
        cooldownUntil,
        ...(quotaSpentUntil !== undefined ? { quotaSpentUntil } : {}),
        epoch: normalizeNonNegativeInt(row.epoch, "epoch"),
        allEpoch: normalizeNonNegativeInt(row.allEpoch, "allEpoch"),
      },
      row.extraJson,
    );
  });
  const body = mergeExtraFields({ version: 1, rows, epochs, allEpoch }, state.extraJson);
  return JSON.stringify(body);
}

interface RawComboEntry {
  readonly key: string;
  readonly rawCooldownUntil: number;
  readonly row: ComboCooldownDaoRow;
}

export function decodeLegacyComboCooldowns(rawJson: string): ComboCooldownDaoRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!isPlainObject(parsed)) return [];
  const rawEntries: RawComboEntry[] = [];
  const markers = new Map<string, number>();
  for (const [key, value] of Object.entries(parsed)) {
    if (isForbiddenPropertyKey(key) || !isPlainObject(value)) continue;
    const rawCooldownUntil = value.cooldownUntil;
    if (typeof rawCooldownUntil !== "number" || !Number.isFinite(rawCooldownUntil) || rawCooldownUntil < 0) {
      continue;
    }
    if (key.startsWith(COMBO_EXHAUSTION_ONLY_MARKER_PREFIX)) {
      if (key.length > COMBO_EXHAUSTION_ONLY_MARKER_PREFIX.length) {
        markers.set(key.slice(COMBO_EXHAUSTION_ONLY_MARKER_PREFIX.length), rawCooldownUntil);
      }
      continue;
    }
    const cooldownUntil = normalizeDeadlineMs(rawCooldownUntil, "cooldownUntil");
    const status =
      typeof value.status === "number" && Number.isSafeInteger(value.status) ? value.status : undefined;
    const quotaExhausted = value.quotaExhausted === true ? (true as const) : undefined;
    const exhaustionOnly = value.exhaustionOnly === true ? (true as const) : undefined;
    const extraJson = extractExtraFields(value, COMBO_ROW_KEYS);
    rawEntries.push({
      key,
      rawCooldownUntil,
      row: {
        key,
        cooldownUntil,
        ...(status !== undefined ? { status } : {}),
        ...(quotaExhausted ? { quotaExhausted } : {}),
        ...(exhaustionOnly ? { exhaustionOnly } : {}),
        ...(extraJson ? { extraJson } : {}),
      },
    });
  }
  return rawEntries.map(({ key, rawCooldownUntil, row }) => {
    // Compare marker against raw cooldownUntil before Math.ceil so distinct fractional deadlines never pair.
    if (row.quotaExhausted === true && markers.get(key) === rawCooldownUntil) {
      return { ...row, exhaustionOnly: true as const };
    }
    return row;
  });
}

export function encodeLegacyComboCooldowns(rows: readonly ComboCooldownDaoRow[]): string {
  const out = nullProtoRecord<Record<string, unknown>>();
  for (const row of rows) {
    if (!row.key || isForbiddenPropertyKey(row.key) || row.key.startsWith(COMBO_EXHAUSTION_ONLY_MARKER_PREFIX)) {
      throw new RangeError("invalid combo cooldown key");
    }
    const cooldownUntil = normalizeDeadlineMs(row.cooldownUntil, "cooldownUntil");
    const base: Record<string, unknown> = {
      cooldownUntil,
      ...(typeof row.status === "number" && Number.isSafeInteger(row.status) ? { status: row.status } : {}),
      ...(row.quotaExhausted === true ? { quotaExhausted: true } : {}),
      ...(row.exhaustionOnly === true ? { exhaustionOnly: true } : {}),
    };
    out[row.key] = mergeExtraFields(base, row.extraJson);
    if (row.exhaustionOnly === true) {
      out[`${COMBO_EXHAUSTION_ONLY_MARKER_PREFIX}${row.key}`] = { cooldownUntil };
    }
  }
  return JSON.stringify(out);
}
