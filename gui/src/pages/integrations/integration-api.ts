import { readJsonIfOk } from "../../fetch-json";
import { parseAsideProfileStatus, parseAsideProfileOutcomes, type AsideProfileOutcome } from "./aside-profile-contract";

export const FILE_INTEGRATION_CLIENTS = [
  "qoder",
  "qoder-cn",
  "workbuddy",
  "workbuddy-ai",
  "opencode",
  "pi",
  "omp",
  "hermes",
  "openclaw",
  "kimi",
  "gajae",
  "dsh",
  "mcode",
  "zcode",
  "commandcode",
  "prime",
  "aside",
  "raycast",
  "omo",
  "cline",
  "kilo",
  "droid",
  "gentle-shell",
  "t3code",
  "github-copilot-app",
  "github-copilot",
  "gemini-cli",
] as const;

export type FileIntegrationClientId = (typeof FILE_INTEGRATION_CLIENTS)[number];
export type IntegrationClientId = FileIntegrationClientId;
export type IntegrationState = "absent" | "current" | "stale" | "conflict" | "unsafe";
export type UnifiedIntegrationState = "off" | "on" | "modified" | "conflict" | "recovering" | "unavailable";
export type IntegrationSafetyState = IntegrationState;
export type IntegrationReason =
  | "unparseable"
  | "not-regular-file"
  | "foreign-edit"
  | "unowned-key"
  | "blocked-container"
  | "ambiguous-selector"
  | "candidate-conflict"
  | "unresolvable-path";

export type IntegrationRefusalReason =
  | "not_installed"
  | "conflict"
  | "unsafe"
  | "copilot_linked_sessions"
  | "copilot_active_models"
  | "copilot_unsafe_settings"
  | "non_loopback"
  | "superseded_store"
  | "drift_requires_confirm"
  | "snapshot_expired"
  | "write_failed";

export type RaycastPlan = "pro" | "free" | "unknown";

/**
 * Raycast's app-side facts, sent only on `/api/client-integrations/raycast`.
 * Custom Providers is a Pro feature, so a `current` file can still be one
 * Raycast ignores — this is what lets the page say so instead of showing green.
 */
export interface RaycastInstall {
  plan: RaycastPlan;
  appPath: string | null;
  aiDirPresent: boolean;
}

/**
 * Why a client's provider store is not written. `missing-store` is the one with a
 * remedy the operator performs: create the store with `missingStoreDocument`.
 */
export type IntegrationSupersededReason = "owned-config-file" | "unestablished-schema" | "missing-store";

export interface IntegrationStatus {
  clientId: FileIntegrationClientId;
  state: IntegrationState;
  unifiedState?: UnifiedIntegrationState;
  safetyState?: IntegrationSafetyState;
  installed: boolean;
  pendingOperation?: { kind: IntegrationJournalRow["kind"]; opId?: string; restores?: string };
  configPath: string;
  appliedAt?: string;
  lastOpId?: string;
  reason?: IntegrationReason;
  conflictPaths?: string[];
  candidateFailurePath?: string;
  /** A conflict that turning the integration off resolves: it takes out what is ours and leaves the user's changes. */
  canDisconnect?: boolean;
  /**
   * The store this client reads instead of `configPath`, when one exists.
   *
   * Independent of `state`: the block can be current in a file the client
   * stopped opening, which is the one case where a green badge alone misleads.
   * Same role as `raycast`, whose plan can make a written file inert.
   */
  supersededBy?: string;
  /** Why `supersededBy` is not written; the server sends it exactly when it sends the path. */
  supersededReason?: IntegrationSupersededReason;
  /** `missing-store` only: what to create the missing store with. */
  missingStoreDocument?: string;
  snapshotCount: number;
  retentionDegraded: boolean;
  /** Aside's explicit account-backed profile scope and desired sync state. */
  profileId?: number;
  enabled?: boolean;
  /** The Hermes profile a profile-scoped read describes (#7674). */
  hermesProfile?: string;
  /** Why a listed Hermes profile cannot be changed safely. */
  error?: string;
  raycast?: RaycastInstall;
  droidReasoning?: DroidReasoningStatus;
}

export function unifiedStateOf(status: Pick<IntegrationStatus, "state" | "unifiedState" | "installed">): UnifiedIntegrationState {
  if (status.unifiedState) return status.unifiedState;
  if (!status.installed || status.state === "unsafe") return "unavailable";
  if (status.state === "conflict") return "conflict";
  if (status.state === "stale") return "modified";
  return status.state === "current" ? "on" : "off";
}

export interface DroidReasoningModel {
  model: string;
  label: string;
  efforts: string[];
}

export interface DroidReasoningStatus {
  models: DroidReasoningModel[];
  defaults: Record<string, string>;
}

/**
 * A state that blocks connecting while disconnecting still works: a candidate issue beside Kilo's recorded file, or any
 * conflict the server reports with canDisconnect.
 */
export function canDisableKiloWithCandidateIssue(status: IntegrationStatus): boolean {
  return status.canDisconnect === true || status.clientId === "kilo" && !!status.lastOpId
    && (status.reason === "candidate-conflict"
      || ((status.safetyState ?? status.state) === "unsafe" && !!status.candidateFailurePath
        && status.candidateFailurePath !== status.configPath));
}

export interface IntegrationStateListEnvelope {
  clients: IntegrationStatus[];
}

export interface IntegrationJournalRow {
  omoChanges?: { fields: string[]; beforeCount: number; afterCount: number };
  opId: string;
  clientId: IntegrationClientId;
  kind: "apply" | "disable" | "refresh" | "restore" | "overwrite";
  at: string;
  configPath: string;
  snapshot: "none" | "stored" | "expired";
  undoable: boolean;
  /**
   * Server-computed. The DELETE route enforces the same rule, and a second
   * copy of it here would drift; false for a client newest row, which stays
   * available as the undo entry point.
   */
  deletable: boolean;
  profileId?: number;
}

export interface IntegrationJournalEnvelope {
  operations: IntegrationJournalRow[];
}

export interface IntegrationMutationResult {
  ok: true;
  clientId: FileIntegrationClientId;
  changed: boolean;
  state: IntegrationSafetyState;
  opId?: string;
  message: string;
  profileId?: number;
}

/** What settling an interrupted change left to decide. "resume" is the operation that never took effect. */
export interface IntegrationRecoveryResult {
  ok: true;
  clientId: FileIntegrationClientId;
  changed: boolean;
  message: string;
  profileId?: number;
  resume?: { operation: IntegrationPlanOperation; opId?: string };
}

export type IntegrationToggleResult = IntegrationMutationResult & { results?: AsideProfileOutcome[] };
export type IntegrationRestoreResult = IntegrationMutationResult;
/** Kept as the shared name consumed by the page surfaces. */
export type IntegrationMutationEnvelope = IntegrationMutationResult;

export type IntegrationPlanOperation = "apply" | "overwrite" | "disable" | "restore";
export type IntegrationPlanChangeKind = "add" | "replace" | "remove" | "snapshot" | "ownership" | "journal";
export type IntegrationPlanForeignEdit = "none" | "unowned" | "foreign-edit" | "drift";

export interface IntegrationPlanChange {
  kind: IntegrationPlanChangeKind;
  path: string;
}

export interface IntegrationMutationPlan {
  version: 1;
  clientId: FileIntegrationClientId;
  operation: IntegrationPlanOperation;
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

export interface IntegrationPlanBinding {
  operation: IntegrationPlanOperation;
  planFingerprint: string;
}

export interface ToggleIntegrationOptions {
  enabled: boolean;
  signal?: AbortSignal;
  overwriteConflict?: boolean;
  profileId?: number;
  binding?: IntegrationPlanBinding;
  droidReasoningDefaults?: Record<string, string>;
  /** A named Hermes profile; omitted for the default profile. */
  hermesProfile?: string;
}

export interface RestoreIntegrationOptions {
  opId: string;
  confirmDrift?: boolean;
  signal?: AbortSignal;
  profileId?: number;
  binding: IntegrationPlanBinding;
  hermesProfile?: string;
}

export type IntegrationRefusalCode =
  | "integration_unsafe"
  | "integration_conflict"
  | "integration_drift_confirmation_required"
  | "integration_snapshot_expired"
  | "integration_mutation_failed";

export interface IntegrationRefusalEnvelope {
  error: string;
  code: IntegrationRefusalCode;
  clientId: FileIntegrationClientId;
  state: IntegrationSafetyState;
  reason: IntegrationRefusalReason;
  message: string;
  snapshotPath?: string;
  residual?: boolean;
}

export interface IntegrationErrorEnvelope {
  error?: string;
  code?: string;
  clientId?: FileIntegrationClientId;
  state?: string;
  reason?: string;
  message?: string;
  opId?: string;
  snapshotPath?: string;
  residual?: boolean;
  validClients?: readonly FileIntegrationClientId[];
  hint?: string;
  results?: AsideProfileOutcome[];
  plan?: IntegrationMutationPlan;
}

export type IntegrationErrorBody = IntegrationErrorEnvelope | IntegrationRefusalEnvelope;

const REFUSAL_REASONS: ReadonlySet<string> = new Set<IntegrationRefusalReason>([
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
]);
const REFUSAL_CODES: ReadonlySet<string> = new Set<IntegrationRefusalCode>([
  "integration_unsafe",
  "integration_conflict",
  "integration_drift_confirmation_required",
  "integration_snapshot_expired",
  "integration_mutation_failed",
]);
const INTEGRATION_STATES: ReadonlySet<string> = new Set<IntegrationSafetyState>([
  "absent",
  "current",
  "stale",
  "conflict",
  "unsafe",
]);
const PLAN_OPERATIONS: readonly IntegrationPlanOperation[] = ["apply", "overwrite", "disable", "restore"];
const PLAN_CHANGE_KINDS: readonly IntegrationPlanChangeKind[] = ["add", "replace", "remove", "snapshot", "ownership", "journal"];
const PLAN_FOREIGN_EDITS: readonly IntegrationPlanForeignEdit[] = ["none", "unowned", "foreign-edit", "drift"];
const PLAN_KEYS = new Set(["version", "clientId", "operation", "state", "foreignEdit", "changes", "fingerprint", "canApply", "willChange", "refusalReason", "supersededReason", "missingStoreDocument", "profileId"]);
const SUPERSEDED_REASONS: ReadonlySet<string> = new Set<IntegrationSupersededReason>(["owned-config-file", "unestablished-schema", "missing-store"]);
/** Shown verbatim (and echoed by the CLI): one short printable-ASCII line, as a store's empty form is. */
const MISSING_STORE_DOCUMENT = /^[\x20-\x7e]{1,64}$/;
const PLAN_CHANGE_KEYS = new Set(["kind", "path"]);
const PLAN_PSEUDO_PATHS = new Set(["$snapshot", "$ownership", "$journal"]);
const PLAN_SCHEMA_PATHS = new Set([
  "*", // A WorkBuddy legacy document is a top-level model array.
  "provider.opencodex",
  "providers.opencodex",
  "models.providers.opencodex",
  "models.*",
  "modelConfigs.customModels.*",
  "providerInstances.opencodex",
  "model_providers.opencodex",
  "provider_models.opencodex",
  // GitHub Copilot keeps its provider and model rows in two arrays; model rows
  // share the `models.*` template above.
  "providers.[name=opencodex]",
  "env.GOOGLE_GEMINI_BASE_URL",
  "env.GEMINI_API_KEY",
  "settings.security.auth.selectedType",
  "llm-pi-ai.providers.opencodex",
  "custom_provider.opencodex",
  "providers.[id=opencodex]",
  "settings.providers.opencodex",
  "catalog.providers.opencodex",
  "customModels.*",
  // ZCode reads its providers from a second file; a plan for it publishes that
  // file's templates, and a path missing here is rejected as an invalid preview.
  "config.providerConfigRules.providerRules.[providerId=opencodex]",
  "config.modelConfigRules.providerModelRules.*",
  // DSH 0.1.7+ reads routes from the `llm-pi-ai` row of its Desktop profile patch.
  "[id=llm-pi-ai].config.providers.opencodex",
]);
const PLAN_CHANGE_LIMIT = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every(key => allowed.has(key));
}

function isSafePlanPath(path: string): boolean {
  return PLAN_PSEUDO_PATHS.has(path) || PLAN_SCHEMA_PATHS.has(path);
}

function invalidPreviewResponse(): IntegrationApiError {
  return new IntegrationApiError(502, { code: "invalid_integration_preview_response" });
}

export function parseIntegrationMutationPlan(value: unknown): IntegrationMutationPlan {
  if (!isRecord(value) || !hasOnlyKeys(value, PLAN_KEYS)
    || value.version !== 1
    || !FILE_INTEGRATION_CLIENTS.includes(value.clientId as FileIntegrationClientId)
    || !PLAN_OPERATIONS.includes(value.operation as IntegrationPlanOperation)
    || !INTEGRATION_STATES.has(String(value.state))
    || !PLAN_FOREIGN_EDITS.includes(value.foreignEdit as IntegrationPlanForeignEdit)
    /*
     * The version is matched as a version, not as `p1`. The server calls this
     * token opaque and bumps its prefix whenever the inputs it binds change; a
     * literal here made that bump a silent client-side rejection of every
     * preview, which is a worse failure than the drift it was meant to catch.
     */
    || typeof value.fingerprint !== "string" || !/^p[0-9]+:(?:[0-9a-f]{32}|unbound)$/.test(value.fingerprint)
    || typeof value.canApply !== "boolean" || typeof value.willChange !== "boolean"
    || !Array.isArray(value.changes) || value.changes.length > PLAN_CHANGE_LIMIT
    || (value.profileId !== undefined && (typeof value.profileId !== "number" || !Number.isSafeInteger(value.profileId) || value.profileId < 0))
    || (value.profileId !== undefined && value.clientId !== "aside")
    || (value.refusalReason !== undefined && !REFUSAL_REASONS.has(String(value.refusalReason)))
    || (value.supersededReason !== undefined
      && (value.refusalReason !== "superseded_store" || typeof value.supersededReason !== "string"
        || !SUPERSEDED_REASONS.has(value.supersededReason)))
    || (value.missingStoreDocument !== undefined
      && (value.supersededReason !== "missing-store" || typeof value.missingStoreDocument !== "string"
        || !MISSING_STORE_DOCUMENT.test(value.missingStoreDocument)))) {
    throw invalidPreviewResponse();
  }
  const changes: IntegrationPlanChange[] = [];
  let previousOrder = -1;
  let previousPath = "";
  const seenByKind = new Map<IntegrationPlanChangeKind, Set<string>>();
  for (const item of value.changes) {
    if (!isRecord(item) || !hasOnlyKeys(item, PLAN_CHANGE_KEYS)
      || !PLAN_CHANGE_KINDS.includes(item.kind as IntegrationPlanChangeKind)
      || typeof item.path !== "string" || !isSafePlanPath(item.path)) throw invalidPreviewResponse();
    const order = PLAN_CHANGE_KINDS.indexOf(item.kind as IntegrationPlanChangeKind);
    if (order < previousOrder || (order === previousOrder && item.path <= previousPath)) throw invalidPreviewResponse();
    const kind = item.kind as IntegrationPlanChangeKind;
    const paths = seenByKind.get(kind) ?? new Set<string>();
    if (paths.has(item.path)) throw invalidPreviewResponse();
    paths.add(item.path);
    seenByKind.set(kind, paths);
    previousOrder = order;
    previousPath = item.path;
    changes.push({ kind, path: item.path });
  }
  if ((value.willChange && (!value.canApply || changes.length === 0))
    || (!value.willChange && changes.length !== 0)
    || ((value.fingerprint as string).endsWith(":unbound") && value.canApply)
    || (value.canApply === (value.refusalReason !== undefined))) throw invalidPreviewResponse();
  return {
    version: 1,
    clientId: value.clientId as FileIntegrationClientId,
    operation: value.operation as IntegrationPlanOperation,
    state: value.state as IntegrationState,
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

/** Writer refusals are identified by their canonical reason, never by state. */
export function isIntegrationRefusalEnvelope(body: unknown): body is IntegrationRefusalEnvelope {
  if (!isRecord(body) || !REFUSAL_REASONS.has(String(body.reason))) return false;
  return typeof body.error === "string"
    && REFUSAL_CODES.has(String(body.code))
    && FILE_INTEGRATION_CLIENTS.includes(body.clientId as FileIntegrationClientId)
    && INTEGRATION_STATES.has(String(body.state))
    && typeof body.message === "string";
}

export class IntegrationApiError extends Error {
  readonly refusal: IntegrationRefusalEnvelope | null;
  readonly status: number;
  readonly body: IntegrationErrorBody;
  readonly stalePlan: IntegrationMutationPlan | null;

  // Parameter properties are erasable-syntax violations under the GUI's
  // stricter tsconfig, which the root typecheck does not enforce; the build
  // does. Assign them in the body instead.
  constructor(status: number, body: IntegrationErrorBody) {
    const refusal = isIntegrationRefusalEnvelope(body) ? body : null;
    super(refusal?.message ?? body.error ?? body.message ?? String(status));
    this.name = "IntegrationApiError";
    this.status = status;
    this.body = body;
    this.refusal = refusal;
    this.stalePlan = body.code === "integration_preview_stale" && "plan" in body && body.plan ? body.plan : null;
  }
}

/** A concurrent tab already completed the requested journal deletion. */
export function isMissingJournalEntry(error: unknown): boolean {
  return error instanceof IntegrationApiError
    && error.status === 404
    && error.body.code === "integration_operation_not_found";
}

async function readErrorBody(response: Response): Promise<IntegrationErrorEnvelope> {
  let body: unknown;
  try {
    body = await response.json() as unknown;
  } catch {
    return {};
  }
  if (!isRecord(body)) return {};
  if (body.code === "integration_preview_stale") {
    return { code: body.code, plan: parseIntegrationMutationPlan(body.plan) };
  }
  return body as IntegrationErrorEnvelope;
}

async function readResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new IntegrationApiError(response.status, await readErrorBody(response));
  }
  const body = await readJsonIfOk<T>(response);
  if (body == null) {
    throw new IntegrationApiError(response.status, {});
  }
  return body;
}

export { readResponse as readIntegrationResponse };

export function isIntegrationPreviewUnavailable(error: unknown): boolean {
  return error instanceof IntegrationApiError && error.body.code === "integration_preview_unavailable";
}

export function bindingFor(plan: IntegrationMutationPlan): IntegrationPlanBinding {
  return { operation: plan.operation, planFingerprint: plan.fingerprint };
}

function profilePath(profileId: number): string {
  if (!Number.isSafeInteger(profileId) || profileId < 0) throw new IntegrationApiError(400, { code: "invalid_aside_profile" });
  return `/api/client-integrations/aside/profiles/${profileId}`;
}

function clientPath(client: FileIntegrationClientId, profileId?: number): string {
  if (profileId !== undefined) {
    if (client !== "aside") throw new IntegrationApiError(400, { code: "invalid_aside_profile" });
    return profilePath(profileId);
  }
  return client === "aside" ? "/api/client-integrations/aside/profiles" : `/api/client-integrations/${encodeURIComponent(client)}`;
}

/**
 * The query that scopes a request to a named Hermes profile. Shared paths also name the client,
 * which the server requires before it reads `profile` as a Hermes name rather than an Aside id.
 */
function hermesScope(hermesProfile: string | undefined, sharedPath: boolean): string {
  if (hermesProfile === undefined) return "";
  const profile = `profile=${encodeURIComponent(hermesProfile)}`;
  return sharedPath ? `client=hermes&${profile}` : profile;
}

function withQuery(path: string, query: string): string {
  return query ? `${path}${path.includes("?") ? "&" : "?"}${query}` : path;
}

function invalidHermesResponse(): IntegrationApiError {
  return new IntegrationApiError(502, { code: "invalid_hermes_profile_response" });
}

export async function loadIntegrationStates(apiBase: string, signal?: AbortSignal) {
  return readResponse<IntegrationStateListEnvelope>(
    await fetch(`${apiBase}/api/client-integrations`, { signal }),
  );
}

export async function loadIntegrationState(
  apiBase: string,
  client: FileIntegrationClientId,
  signal?: AbortSignal,
  profileId?: number,
  hermesProfile?: string,
) {
  const result = await readResponse<IntegrationStatus>(
    await fetch(`${apiBase}${withQuery(clientPath(client, profileId), hermesScope(hermesProfile, false))}`, { signal }),
  );
  if (hermesProfile !== undefined && (client !== "hermes" || result.hermesProfile !== hermesProfile)) throw invalidHermesResponse();
  if (profileId !== undefined) {
    const parsed = parseAsideProfileStatus(result);
    if (!parsed || parsed.profileId !== profileId) throw new IntegrationApiError(502, { code: "invalid_aside_profile_response" });
    return parsed;
  }
  return result;
}

export async function loadIntegrationJournal(
  apiBase: string,
  client?: FileIntegrationClientId,
  signal?: AbortSignal,
  profileId?: number,
  hermesProfile?: string,
) {
  if (profileId !== undefined && client !== "aside") throw new IntegrationApiError(400, { code: "invalid_aside_profile" });
  if (hermesProfile !== undefined && client !== "hermes") throw new IntegrationApiError(400, { code: "invalid_hermes_profile" });
  const path = client === "aside" ? `${clientPath(client, profileId)}/journal`
    : withQuery(`/api/client-integrations/journal${client ? `?client=${encodeURIComponent(client)}` : ""}`, hermesScope(hermesProfile, false));
  const result = await readResponse<IntegrationJournalEnvelope>(
    await fetch(`${apiBase}${path}`, { signal }),
  );
  if (profileId !== undefined && (!Array.isArray(result.operations)
    || result.operations.some(row => row.clientId !== "aside" || row.profileId !== profileId))) throw new IntegrationApiError(502, { code: "invalid_aside_profile_response" });
  return result;
}

export async function previewIntegrationMutation(
  apiBase: string,
  client: FileIntegrationClientId,
  operation: Exclude<IntegrationPlanOperation, "restore">,
  signal?: AbortSignal,
  profileId?: number,
  droidReasoningDefaults?: Record<string, string>,
  hermesProfile?: string,
) {
  const path = profileId === undefined
    ? withQuery("/api/client-integrations/preview", hermesScope(hermesProfile, true))
    : `${profilePath(profileId)}/preview`;
  const requestBody = {
    ...(profileId === undefined ? { clientId: client } : {}),
    operation,
    ...(client === "droid" && droidReasoningDefaults !== undefined ? { droidReasoningDefaults } : {}),
  };
  const plan = parseIntegrationMutationPlan(await readResponse<unknown>(await fetch(`${apiBase}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(requestBody), signal,
  })));
  if (plan.clientId !== client || plan.operation !== operation || plan.profileId !== profileId) throw invalidPreviewResponse();
  return plan;
}

export async function previewIntegrationRestore(
  apiBase: string,
  opId: string,
  confirmDrift = false,
  signal?: AbortSignal,
  profileId?: number,
  hermesProfile?: string,
) {
  const path = profileId === undefined
    ? withQuery("/api/client-integrations/restore/preview", hermesScope(hermesProfile, true))
    : `${profilePath(profileId)}/preview`;
  const body = profileId === undefined ? { opId, confirmDrift } : { operation: "restore", opId, confirmDrift };
  const plan = parseIntegrationMutationPlan(await readResponse<unknown>(await fetch(`${apiBase}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  })));
  if (plan.operation !== "restore" || plan.profileId !== profileId) throw invalidPreviewResponse();
  return plan;
}

/**
 * Settle the client's interrupted change on the server. This starts no other change and edits no preference.
 *
 * An answer with "resume" still needs the user's confirmation through the ordinary dialog for that operation.
 */
export async function recoverIntegration(
  apiBase: string,
  client: FileIntegrationClientId,
  { profileId, hermesProfile, signal }: { profileId?: number; hermesProfile?: string; signal?: AbortSignal } = {},
): Promise<IntegrationRecoveryResult> {
  const path = profileId === undefined
    ? withQuery("/api/client-integrations/recover", hermesScope(hermesProfile, true))
    : `${profilePath(profileId)}/recover`;
  const result = await readResponse<IntegrationRecoveryResult>(await fetch(`${apiBase}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(profileId === undefined ? { clientId: client } : {}), signal,
  }));
  if (profileId !== undefined && result.profileId !== profileId) throw new IntegrationApiError(502, { code: "invalid_aside_profile_response" });
  return result;
}

export async function toggleIntegration(apiBase: string, client: FileIntegrationClientId, options: ToggleIntegrationOptions) {
  const { enabled, signal, overwriteConflict, profileId, binding, droidReasoningDefaults, hermesProfile } = options;
  if (hermesProfile !== undefined && client !== "hermes") throw new IntegrationApiError(400, { code: "invalid_hermes_profile" });
  const expectedOperation: IntegrationPlanOperation = enabled ? (overwriteConflict ? "overwrite" : "apply") : "disable";
  let result: IntegrationToggleResult | { ok: false; message?: string; results?: unknown };
  try {
    result = await readResponse<IntegrationToggleResult | { ok: false; message?: string; results?: unknown }>(await fetch(`${apiBase}${withQuery(clientPath(client, profileId), hermesScope(hermesProfile, false))}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled, ...(overwriteConflict === true ? { overwriteConflict: true } : {}), ...binding,
        ...(client === "droid" && droidReasoningDefaults !== undefined ? { droidReasoningDefaults } : {}) }),
      signal,
    }));
  } catch (error) {
    if (error instanceof IntegrationApiError && error.stalePlan
      && (error.stalePlan.clientId !== client || error.stalePlan.operation !== expectedOperation
        || error.stalePlan.profileId !== profileId)) throw invalidPreviewResponse();
    throw error;
  }
  const outcomes = result.results === undefined ? undefined : parseAsideProfileOutcomes(result.results);
  if (client === "aside" && result.results !== undefined && (!outcomes
    || result.ok !== outcomes.every(row => row.ok))) {
    throw new IntegrationApiError(502, { code: "invalid_aside_profile_response" });
  }
  if (result.ok !== true) throw new IntegrationApiError(207, {
    code: client === "aside" ? "aside_profile_partial" : "integration_mutation_failed", message: result.message,
    results: outcomes ?? undefined,
  });
  if (profileId !== undefined && result.profileId !== profileId) throw new IntegrationApiError(502, { code: "invalid_aside_profile_response" });
  return { ...result, ...(outcomes ? { results: outcomes } : {}) };
}

export async function restoreIntegration(
  apiBase: string,
  options: RestoreIntegrationOptions,
) {
  const { opId, confirmDrift = false, signal, profileId, binding, hermesProfile } = options;
  let result: IntegrationRestoreResult;
  try {
    result = await readResponse<IntegrationRestoreResult>(await fetch(`${apiBase}${profileId === undefined ? withQuery("/api/client-integrations/restore", hermesScope(hermesProfile, true)) : `${profilePath(profileId)}/restore`}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ opId, confirmDrift, ...binding }),
      signal,
    }));
  } catch (error) {
    if (error instanceof IntegrationApiError && error.stalePlan
      && (error.stalePlan.operation !== "restore" || error.stalePlan.profileId !== profileId)) throw invalidPreviewResponse();
    throw error;
  }
  if (profileId !== undefined && result.profileId !== profileId) throw new IntegrationApiError(502, { code: "invalid_aside_profile_response" });
  return result;
}

/**
 * Retire one rollback row.
 *
 * The opId rides in the query string because the route reads it there. CSRF is
 * not set here on purpose: api.ts attaches the header to every method that is
 * not GET or HEAD, so a second copy would only be able to disagree.
 */
export async function deleteJournalEntry(
  apiBase: string,
  opId: string,
  signal?: AbortSignal,
  profileId?: number,
  hermesProfile?: string,
) {
  const result = await readResponse<{
    ok: true;
    opId: string;
    clientId: FileIntegrationClientId;
    snapshotRemoved: boolean;
    profileId?: number;
  }>(
    await fetch(`${apiBase}${withQuery(profileId === undefined ? "/api/client-integrations/journal" : `${profilePath(profileId)}/journal`, hermesScope(hermesProfile, true))}${hermesProfile === undefined ? "?" : "&"}opId=${encodeURIComponent(opId)}`, {
      method: "DELETE",
      signal,
    }),
  );
  if (profileId !== undefined && result.profileId !== profileId) throw new IntegrationApiError(502, { code: "invalid_aside_profile_response" });
  return result;
}

/*
 * Overview-only readers for the five surfaces that are not file clients.
 *
 * These deliberately do NOT throw and do NOT go through `readResponse`. A file
 * client's failure carries a refusal envelope with a snapshot path and a
 * recovery message the user needs; these five are read-only status probes, and
 * the only thing the overview can say about a failed one is "unknown". Turning
 * that into a thrown error would take down the whole grid for one slow route.
 *
 * Each returns only the fields the overview maps. `/api/claude-code` answers
 * ~36 KB including every context window and alias; reading two of its fields
 * and discarding the rest keeps this surface off a shape it does not own.
 */

async function readOptional<T>(request: Promise<Response>): Promise<T | null> {
  try {
    const response = await request;
    if (!response.ok) return null;
    return await readJsonIfOk<T>(response) ?? null;
  } catch {
    return null;
  }
}

export async function loadCodexRoutingStatus(apiBase: string, signal?: AbortSignal) {
  const body = await readOptional<{
    desiredEnabled?: unknown;
    installed?: unknown;
    observedKind?: unknown;
    routingInjected?: unknown;
    status?: unknown;
    recommendedCommand?: unknown;
  }>(fetch(`${apiBase}/api/startup-health`, { signal }));
  if (!body) return null;
  return {
    routingInjected: body.routingInjected === true,
    status: typeof body.status === "string" ? body.status : undefined,
    recommendedCommand: typeof body.recommendedCommand === "string" ? body.recommendedCommand : null,
  };
}

/**
 * Throws on a failed or malformed read rather than returning null.
 *
 * `readOptional` is right for surfaces that treat "no answer" and "empty" the
 * same. This one cannot: the overview says "Checking…" while a read is in
 * flight and "Key status unavailable" once it has settled badly, and a
 * successfully-returned null collapses both into `ready-empty` with no polling
 * to ever correct it — so the row would claim the user has no keys because a
 * request failed. Throwing is what produces `failed-cold` / `failed-with-stale`,
 * which is the signal the row reads. Aborts never reach a state: an aborted
 * generation is discarded before either data or failure is published.
 */
export async function loadApiKeyCount(apiBase: string, signal?: AbortSignal): Promise<number> {
  const response = await fetch(`${apiBase}/api/keys`, { signal });
  // These two strings are diagnostics for the failure path, never rendered:
  // the row shows the localized `integrations.detail.keyUnavailable` instead.
  // eslint-disable-next-line local-i18n/no-hardcoded-ui-strings -- rejection reason, not UI text
  if (!response.ok) throw new Error(`/api/keys responded ${response.status}`);
  const body = await readJsonIfOk<{ keys?: unknown }>(response);
  if (!body || !Array.isArray(body.keys)) throw new Error("/api/keys returned an unexpected body");
  return body.keys.length;
}

export async function loadClaudeCodeStatus(apiBase: string, signal?: AbortSignal) {
  const body = await readOptional<{ enabled?: unknown; authMode?: unknown }>(
    fetch(`${apiBase}/api/claude-code`, { signal }),
  );
  if (!body) return null;
  return {
    enabled: body.enabled === true,
    authMode: typeof body.authMode === "string" ? body.authMode : undefined,
  };
}

export async function loadClaudeDesktopStatus(apiBase: string, signal?: AbortSignal) {
  const body = await readOptional<{
    applied?: unknown;
    stale?: unknown;
    drift?: unknown;
    driftReason?: unknown;
    activeProfile?: unknown;
    appliedAt?: unknown;
    desiredEnabled?: unknown;
    installed?: unknown;
    observedKind?: unknown;
  }>(fetch(`${apiBase}/api/claude-desktop/status`, { signal }));
  if (!body || typeof body.desiredEnabled !== "boolean" || typeof body.installed !== "boolean" || typeof body.observedKind !== "string") return null;
  return {
    desiredEnabled: body.desiredEnabled,
    installed: body.installed,
    observedKind: body.observedKind,
    applied: body.applied === true,
    stale: body.stale === true,
    drift: body.drift === true,
    driftReason: typeof body.driftReason === "string" ? body.driftReason : null,
    // Tri-state on purpose: `null` means undeterminable, which must not be
    // read as "Desktop is serving someone else's profile".
    activeProfile: typeof body.activeProfile === "boolean" ? body.activeProfile : null,
    appliedAt: typeof body.appliedAt === "string" ? body.appliedAt : null,
  };
}

export async function loadGrokFenceStatus(apiBase: string, signal?: AbortSignal) {
  const body = await readOptional<{ present?: unknown; models?: unknown }>(
    fetch(`${apiBase}/api/grok`, { signal }),
  );
  if (!body) return null;
  return {
    present: body.present === true,
    models: Array.isArray(body.models) ? body.models : [],
  };
}
