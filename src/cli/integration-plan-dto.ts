import type { ClientPlanOperation, FileClientId } from "../integrations/client-contract";
import type { IntegrationSafetyState } from "../integrations/unified-state";

export const FILE_INTEGRATION_CLIENTS = [
  "opencode",
  "pi",
  "omp",
  "hermes",
  "openclaw",
  "kimi",
  "gajae",
  "dsh",
  "dsh-tui",
  "mcode",
  "zcode",
  "prime",
  "aside",
  "raycast",
  "omo",
  "cline",
  "commandcode",
  "kilo",
  "droid",
  "qoder",
  "qoder-cn",
  "workbuddy",
  "workbuddy-ai",
  "gentle-shell",
  "t3code",
  "github-copilot-app",
  "github-copilot",
  "gemini-cli",
] as const satisfies readonly FileClientId[];

const REFUSAL_REASONS = [
  "not_installed",
  "conflict",
  "unsafe",
  "copilot_linked_sessions",
  "copilot_active_models",
  "copilot_unsafe_settings",
  "non_loopback",
  "superseded_store",
  "drift_requires_confirm",
  "snapshot_expired",
  "write_failed",
] as const;
type IntegrationRefusalReason = (typeof REFUSAL_REASONS)[number];
export const INTEGRATION_REFUSAL_REASONS: ReadonlySet<string> = new Set(REFUSAL_REASONS);
export const INTEGRATION_STATES: ReadonlySet<string> = new Set<IntegrationSafetyState>([
  "absent",
  "current",
  "stale",
  "conflict",
  "unsafe",
]);
const PLAN_OPERATIONS: readonly ClientPlanOperation[] = ["apply", "overwrite", "disable", "restore"];
const PLAN_CHANGE_KINDS = ["add", "replace", "remove", "snapshot", "ownership", "journal"] as const;
const PLAN_FOREIGN_EDITS = ["none", "unowned", "foreign-edit", "drift"] as const;
const SUPERSEDED_REASONS = ["owned-config-file", "unestablished-schema", "missing-store"] as const;

type IntegrationPlanChangeKind = (typeof PLAN_CHANGE_KINDS)[number];
type IntegrationPlanForeignEdit = (typeof PLAN_FOREIGN_EDITS)[number];
type IntegrationSupersededReason = (typeof SUPERSEDED_REASONS)[number];

interface IntegrationPlanChange {
  kind: IntegrationPlanChangeKind;
  path: string;
}

export interface IntegrationMutationPlan {
  version: 1;
  clientId: FileClientId;
  operation: ClientPlanOperation;
  state: IntegrationSafetyState;
  foreignEdit: IntegrationPlanForeignEdit;
  changes: IntegrationPlanChange[];
  fingerprint: string;
  canApply: boolean;
  willChange: boolean;
  refusalReason?: IntegrationRefusalReason;
  /** `superseded_store` refusals only. The store's path is on the status row, not the plan. */
  supersededReason?: IntegrationSupersededReason;
  missingStoreDocument?: string;
  profileId?: number;
}

const PLAN_KEYS = new Set(["version", "clientId", "operation", "state", "foreignEdit", "changes", "fingerprint", "canApply", "willChange", "refusalReason", "supersededReason", "missingStoreDocument", "profileId"]);
/** What to create a missing store with: echoed to a terminal, so one short printable-ASCII line. */
const MISSING_STORE_DOCUMENT = /^[\x20-\x7e]{1,64}$/;
const PLAN_CHANGE_KEYS = new Set(["kind", "path"]);
const PLAN_PSEUDO_PATHS = new Set(["$snapshot", "$ownership", "$journal"]);
const PLAN_SCHEMA_PATHS = new Set([
  "*", // A WorkBuddy legacy document is a top-level model array.
  "provider.opencodex",
  "providers.opencodex",
  "models.providers.opencodex",
  "models.*",
  "llm-pi-ai.providers.opencodex",
  "custom_provider.opencodex",
  "providers.[id=opencodex]",
  "settings.providers.opencodex",
  "catalog.providers.opencodex",
  "customModels.*",
  "modelConfigs.customModels.*",
  "providerInstances.opencodex",
  "model_providers.opencodex",
  "provider_models.opencodex",
  // GitHub Copilot keeps its provider and model rows in two arrays.
  "providers.[name=opencodex]",
  // Gemini CLI reads two variables from its .env and the sign-in mode from settings.json.
  "env.GOOGLE_GEMINI_BASE_URL",
  "env.GEMINI_API_KEY",
  "settings.security.auth.selectedType",
  // ZCode reads its providers from a second file; a plan for it publishes that
  // file's templates, and a path missing here is rejected as an invalid preview.
  "config.providerConfigRules.providerRules.[providerId=opencodex]",
  "config.modelConfigRules.providerModelRules.*",
  // DSH 0.1.7+ reads routes from the `llm-pi-ai` row of a profile patch.
  "[id=llm-pi-ai].config.providers.opencodex",
]);
const PLAN_CHANGE_LIMIT = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every(key => allowed.has(key));
}

export function isPlanOperation(value: unknown): value is ClientPlanOperation {
  return PLAN_OPERATIONS.includes(value as ClientPlanOperation);
}

function isSafePlanPath(path: string): boolean {
  return PLAN_PSEUDO_PATHS.has(path) || PLAN_SCHEMA_PATHS.has(path);
}

function readChanges(items: unknown[]): IntegrationPlanChange[] | null {
  const changes: IntegrationPlanChange[] = [];
  let previousOrder = -1;
  let previousPath = "";
  for (const item of items) {
    if (!isRecord(item) || !hasOnlyKeys(item, PLAN_CHANGE_KEYS)
      || typeof item.path !== "string" || !isSafePlanPath(item.path)) return null;
    const kind = item.kind as IntegrationPlanChangeKind;
    const order = PLAN_CHANGE_KINDS.indexOf(kind);
    if (order < 0 || order < previousOrder || (order === previousOrder && item.path <= previousPath)) return null;
    previousOrder = order;
    previousPath = item.path;
    changes.push({ kind, path: item.path });
  }
  return changes;
}

type EnumMatch = (allowed: ReadonlySet<string>, value: unknown) => boolean;

function validPlanDetails(value: Record<string, unknown>, matches: EnumMatch): boolean {
  if (value.profileId !== undefined && (value.clientId !== "aside"
    || typeof value.profileId !== "number" || !Number.isSafeInteger(value.profileId) || value.profileId < 0)) return false;
  if (value.refusalReason !== undefined && !matches(INTEGRATION_REFUSAL_REASONS, value.refusalReason)) return false;
  if (value.supersededReason !== undefined && (value.refusalReason !== "superseded_store"
    || !SUPERSEDED_REASONS.includes(value.supersededReason as IntegrationSupersededReason))) return false;
  return value.missingStoreDocument === undefined || (value.supersededReason === "missing-store"
    && typeof value.missingStoreDocument === "string" && MISSING_STORE_DOCUMENT.test(value.missingStoreDocument));
}

export function readIntegrationPlan(value: unknown, matches: EnumMatch): IntegrationMutationPlan | null {
  if (!isRecord(value) || !hasOnlyKeys(value, PLAN_KEYS)
    || value.version !== 1
    || !FILE_INTEGRATION_CLIENTS.includes(value.clientId as FileClientId)
    || !isPlanOperation(value.operation)
    || !matches(INTEGRATION_STATES, value.state)
    || !PLAN_FOREIGN_EDITS.includes(value.foreignEdit as IntegrationPlanForeignEdit)
    // Fingerprint versions advance independently of the plan schema.
    || typeof value.fingerprint !== "string" || !/^p[0-9]+:(?:[0-9a-f]{32}|unbound)$/.test(value.fingerprint)
    || typeof value.canApply !== "boolean" || typeof value.willChange !== "boolean"
    || !Array.isArray(value.changes) || value.changes.length > PLAN_CHANGE_LIMIT
    || !validPlanDetails(value, matches)) return null;

  const changes = readChanges(value.changes);
  if (!changes || value.willChange !== (changes.length > 0)
    || (value.willChange && !value.canApply)
    || (value.fingerprint.endsWith(":unbound") && value.canApply)
    || value.canApply === (value.refusalReason !== undefined)) return null;
  return {
    version: 1,
    clientId: value.clientId as FileClientId,
    operation: value.operation,
    state: value.state as IntegrationSafetyState,
    foreignEdit: value.foreignEdit as IntegrationPlanForeignEdit,
    changes,
    fingerprint: value.fingerprint,
    canApply: value.canApply,
    willChange: value.willChange,
    ...(value.refusalReason === undefined ? {} : { refusalReason: value.refusalReason as IntegrationRefusalReason }),
    ...(value.supersededReason === undefined ? {} : { supersededReason: value.supersededReason as IntegrationSupersededReason }),
    ...(value.missingStoreDocument === undefined ? {} : { missingStoreDocument: value.missingStoreDocument as string }),
    ...(value.profileId === undefined ? {} : { profileId: Number(value.profileId) }),
  };
}

export function decodeIntegrationPlan(value: unknown): IntegrationMutationPlan {
  const plan = readIntegrationPlan(value, (allowed, field) => typeof field === "string" && allowed.has(field));
  if (!plan) throw new Error("Invalid integration preview response");
  return plan;
}
