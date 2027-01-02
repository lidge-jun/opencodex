/**
 * Strict schema, pure fail-closed resolver, and write-time validator for
 * `config.taskDelegationCombos`.
 */
import * as z from "zod/v4";
import { redactSecretString } from "../lib/redact";
import { isAgyAcpProvider } from "../config/schema/agy-acp-references";
import { effectiveProviderAlias } from "../providers/default-aliases";
import { codexAccountNamespaceAccountId } from "../codex/account-namespace-match";
import type { OcxTaskDelegationComboConfig } from "./types";

const GPT_FAMILY_PATTERN = /^(?:gpt-|o1(?:$|[-.])|o3(?:$|[-.])|o4(?:$|[-.])|chatgpt-)/i;
const AGY_MODEL_PATTERN = /^(?:gemini|claude)[-.]/i;
const EFFORT_VALUES = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const COST_TIER_VALUES = ["low", "medium", "high"] as const;
const COMBO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT = 95;
export const DEFAULT_SESSION_IDLE_TTL_MS = 900_000;
const MIN_SESSION_IDLE_TTL_MS = 10_000;
const MAX_SESSION_IDLE_TTL_MS = 3_600_000;
const MAX_TASK_DELEGATION_COMBOS = 32;
const MAX_TARGETS_PER_LIST = 16;

const gptTargetSchema = z.object({
  provider: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(128).regex(GPT_FAMILY_PATTERN, {
    message: "must be a GPT-family model id",
  }),
  reasoningEffort: z.enum(EFFORT_VALUES).optional(),
}).strict();

const agyTargetSchema = z.object({
  model: z.string().trim().min(1).max(128).regex(AGY_MODEL_PATTERN, {
    message: "Antigravity targets must be Gemini or Claude models",
  }),
  reasoningEfforts: z.array(z.enum(EFFORT_VALUES)).min(1).max(6).optional(),
  modelProfile: z.string().max(256).optional(),
  costTier: z.enum(COST_TIER_VALUES).optional(),
}).strict();

const taskDelegationComboSchema = z.object({
  gptTargets: z.array(gptTargetSchema).min(1).max(MAX_TARGETS_PER_LIST),
  agyTargets: z.array(agyTargetSchema).min(1).max(MAX_TARGETS_PER_LIST),
  gptQuotaExhaustedPercent: z.number().int().min(1).max(100).optional(),
  fallbackOnGptError: z.boolean().optional(),
  decisionProvider: z.string().trim().min(1).max(128).optional(),
  decisionModel: z.string().trim().min(1).max(128).optional(),
  decisionTimeoutMs: z.number().int().min(1_000).max(120_000).optional(),
  decisionQuotaSignals: z.boolean().optional(),
  decisionTrustModelProfiles: z.boolean().optional(),
  sessionIdleTtlMs: z.number().int().min(MIN_SESSION_IDLE_TTL_MS).max(MAX_SESSION_IDLE_TTL_MS).optional(),
}).strict();

export const taskDelegationCombosSchema = z.record(
  z.string().regex(COMBO_ID_PATTERN),
  taskDelegationComboSchema,
).refine(map => Object.keys(map).length <= MAX_TASK_DELEGATION_COMBOS, {
  message: `taskDelegationCombos supports at most ${MAX_TASK_DELEGATION_COMBOS} entries`,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAgyProvider(providers: Record<string, unknown>, providerName: string): boolean {
  const direct = Object.hasOwn(providers, providerName) ? providers[providerName] : undefined;
  if (isAgyAcpProvider(providerName, direct)) return true;
  if (direct !== undefined) return false;
  const lower = providerName.toLowerCase();
  for (const [name, row] of Object.entries(providers)) {
    if (!isRecord(row)) continue;
    const alias = typeof row.alias === "string"
      ? row.alias.trim().toLowerCase()
      : effectiveProviderAlias(name)?.toLowerCase();
    if (alias === lower && isAgyAcpProvider(name, row)) return true;
  }
  return false;
}

/** Pure fail-closed reader for `config.taskDelegationCombos`. */
export function resolveTaskDelegationCombosConfig(
  raw: unknown,
  context: { providers?: unknown; codexAccountNamespaces?: unknown } = {},
): Record<string, OcxTaskDelegationComboConfig> {
  const parsed = taskDelegationCombosSchema.safeParse(raw);
  if (!parsed.success) return {};
  if (taskDelegationCombosConfigError({ ...context, taskDelegationCombos: raw })) return {};
  return parsed.data as Record<string, OcxTaskDelegationComboConfig>;
}

/** Strict write-time validator used by `src/config/diagnostics.ts`. */
export function taskDelegationCombosConfigError(rawConfig: unknown): string | null {
  if (!isRecord(rawConfig) || rawConfig.taskDelegationCombos === undefined) return null;
  const parsed = taskDelegationCombosSchema.safeParse(rawConfig.taskDelegationCombos);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return redactSecretString(`schema_invalid: taskDelegationCombos${first?.path.length ? "." + first.path.join(".") : ""}: ${first?.message ?? "invalid configuration"}`);
  }
  const providers = isRecord(rawConfig.providers) ? rawConfig.providers : {};
  for (const [comboId, combo] of Object.entries(parsed.data)) {
    for (let i = 0; i < combo.gptTargets.length; i++) {
      const target = combo.gptTargets[i]!;
      if (codexAccountNamespaceAccountId(rawConfig.codexAccountNamespaces, target.provider) !== undefined) continue;
      if (isAgyProvider(providers, target.provider)) {
        return redactSecretString(`taskDelegationCombos.${comboId}.gptTargets.${i}.provider: GPT targets cannot use an Antigravity (agy-acp) provider`);
      }
    }
  }
  return null;
}
