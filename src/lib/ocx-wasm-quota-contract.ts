export type VendorQuotaVendor =
  | "cursor_period_usage"
  | "cursor_usage_summary"
  | "cursor_auth_usage"
  | "anthropic_oauth_usage"
  | "antigravity_quota_summary"
  | "antigravity_available_models"
  | "xai_weekly_credits"
  | "xai_legacy_billing"
  | "volcengine_afp"
  | "volcengine_coding_plan"
  | "ollama_cloud_balance"
  | "ollama_cloud_usage"
  | "zai_quota_limits"
  | "zai_quota_legacy"
  | "kimi_usage"
  | "command_code_credits"
  | "opencode_go_usage"
  | "cline_usage_limits"
  | "minimax_remains"
  | "synthetic_quotas"
  | "openrouter_key_info"
  | "deepseek_balance"
  | "moonshot_balance"
  | "venice_balance"
  | "deepinfra_checklist"
  | "neuralwatt_quota"
  | "abliteration_credits"
  | "bf16_account_me"
  | "vercel_ai_gateway_credits"
  | "mistral_budget"
  | "a6api_billing";

export const VENDOR_QUOTA_VENDORS = new Set<VendorQuotaVendor>([
  "cursor_period_usage",
  "cursor_usage_summary",
  "cursor_auth_usage",
  "anthropic_oauth_usage",
  "antigravity_quota_summary",
  "antigravity_available_models",
  "xai_weekly_credits",
  "xai_legacy_billing",
  "volcengine_afp",
  "volcengine_coding_plan",
  "ollama_cloud_balance",
  "ollama_cloud_usage",
  "zai_quota_limits",
  "zai_quota_legacy",
  "kimi_usage",
  "command_code_credits",
  "opencode_go_usage",
  "cline_usage_limits",
  "minimax_remains",
  "synthetic_quotas",
  "openrouter_key_info",
  "deepseek_balance",
  "moonshot_balance",
  "venice_balance",
  "deepinfra_checklist",
  "neuralwatt_quota",
  "abliteration_credits",
  "bf16_account_me",
  "vercel_ai_gateway_credits",
  "mistral_budget",
  "a6api_billing",
]);

export interface VendorQuotaRequest {
  vendor: VendorQuotaVendor;
  payload: unknown;
  secondaryPayload?: unknown;
  tertiaryPayload?: unknown;
  nowMs: number;
  isChinaHost?: boolean;
  knownFamiliesOnly?: boolean;
  includeClaudeExtraUsage?: boolean;
}

type VendorQuotaOutcomeKind = "ok" | "authoritative_empty" | "terminal_failure";

export interface ParsedQuotaWindow {
  label: string;
  displayLabel?: string;
  percent: number;
  utilizationRatio: number;
  resetAtMs?: number;
  modelId?: string;
  scope?: string;
  weeklyAllowancePercent?: number;
}

interface ParsedUnknownBudgetWindow {
  label: string;
  resetAtMs?: number;
}

interface ParsedCreditsUsd {
  used: number;
  limit: number;
  remaining: number;
  percent: number;
  utilizationRatio: number;
  expiresAtMs?: number;
  unlimited?: boolean;
}

export interface ParsedCursorPlanMetadata {
  planName?: string;
  price?: string;
  includedUsagePeriod?: string;
  includedUsageResetsAtMs?: number;
  billingCycleEndMs?: number;
  keptLegacyPlanName?: string;
  isMerged?: boolean;
  legacySuperGrokPlan?: string;
  legacyTeamSeat?: boolean;
}

export interface ParsedVendorQuota {
  fiveHourPercent?: number;
  fiveHourUtilizationRatio?: number;
  fiveHourResetAtMs?: number;
  weeklyPercent?: number;
  weeklyUtilizationRatio?: number;
  weeklyResetAtMs?: number;
  monthlyPercent?: number;
  monthlyUtilizationRatio?: number;
  monthlyResetAtMs?: number;
  customWindows?: ParsedQuotaWindow[];
  displayWindows?: ParsedQuotaWindow[];
  unknownBudgetWindows?: ParsedUnknownBudgetWindow[];
  creditsUsd?: ParsedCreditsUsd;
  planLabel?: string;
  cursorPlan?: ParsedCursorPlanMetadata;
  claudeExtraUsage?: string;
  windows?: ParsedQuotaWindow[];
  updatedAtMs: number;
}

export interface VendorQuotaResponse {
  outcome: VendorQuotaOutcomeKind;
  source?: string;
  quota?: ParsedVendorQuota;
  inferenceQuota?: ParsedVendorQuota;
  reverseEngineered?: boolean;
  displayOnly?: boolean;
  familyEnumeration?: boolean;
  inactiveSessionPercent?: number;
  retireMonthlyFallback?: boolean;
}

export type WasmQuotaPoolWindowKind = "burst_5h" | "daily" | "weekly" | "monthly" | "credits" | "custom";
export type WasmQuotaPoolSource = "measured" | "header" | "estimated";
export type WasmQuotaPoolUnit = "requests" | "tokens" | "credits" | "usd";

export interface WasmPooledWindowInput {
  id: string;
  kind: WasmQuotaPoolWindowKind;
  label: string;
  usedPercent?: number;
  used?: number;
  limit?: number;
  unit?: WasmQuotaPoolUnit;
  resetsAt?: string;
  windowSeconds?: number;
  scopeModel?: string;
  source: WasmQuotaPoolSource;
  observedAt: string;
  exhausted?: boolean;
}

export interface WasmPooledAccountInput {
  eligible: boolean;
  weight: number;
  windows: WasmPooledWindowInput[];
}

export interface PooledQuotaRequest {
  accounts: WasmPooledAccountInput[];
  nowMs: number;
}

export interface WasmPooledWindowOutput {
  id: string;
  kind: WasmQuotaPoolWindowKind;
  label: string;
  usedPercent?: number;
  utilizationRatio?: number;
  unit?: WasmQuotaPoolUnit;
  resetsAt?: string;
  resetAtMs?: number;
  windowSeconds?: number;
  scopeModel?: string;
  source: WasmQuotaPoolSource;
  observedAt: string;
  observedAtMs: number;
  exhausted?: boolean;
}

export interface PooledQuotaResponse {
  windows: WasmPooledWindowOutput[];
}
