import {
  FILE_CLIENT_IDS,
  fileClientRequest, fileClientsRequest, fileHistoryRemoveRequest, fileHistoryRequest, filePreviewRequest,
  fileRecoverRequest, fileRestorePreviewRequest, fileRestoreRequest, fileSwitchRequest,
  type ClientPlanBinding, type ClientPlanOperation, type FileClientId, type FileClientTarget,
} from "../../../../src/integrations/client-contract";
import {
  INTEGRATION_REFUSAL_REASONS, INTEGRATION_STATES, readIntegrationPlan, type IntegrationMutationPlan,
} from "../../../../src/cli/integration-plan-dto";
import type { IntegrationSafetyState, UnifiedIntegrationState } from "../../../../src/integrations/unified-state";
import { readJsonIfOk } from "../../fetch-json";
import { parseAsideProfileStatus, parseAsideProfileOutcomes, type AsideProfileOutcome } from "./aside-profile-contract";
import { sendClientRequest } from "./client-request";

export const FILE_INTEGRATION_CLIENTS = FILE_CLIENT_IDS;
export type FileIntegrationClientId = FileClientId;
type IntegrationClientId = FileIntegrationClientId;
export type { IntegrationMutationPlan, IntegrationSafetyState };
export type IntegrationState = IntegrationSafetyState;
export type IntegrationReason =
  | "unparseable"
  | "not-regular-file"
  | "foreign-edit"
  | "unowned-key"
  | "blocked-container"
  | "ambiguous-selector"
  | "candidate-conflict"
  | "unresolvable-path";

type IntegrationRefusalReason = NonNullable<IntegrationMutationPlan["refusalReason"]>;
type RaycastPlan = "pro" | "free" | "unknown";

export interface RaycastInstall {
  plan: RaycastPlan;
  appPath: string | null;
  aiDirPresent: boolean;
}

type IntegrationSupersededReason = NonNullable<IntegrationMutationPlan["supersededReason"]>;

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
  sharedOwner?: FileIntegrationClientId;
  candidateFailurePath?: string;
  /** A conflict that turning the integration off resolves: it takes out what is ours and leaves the user's changes. */
  canDisconnect?: boolean;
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

interface DroidReasoningModel {
  model: string;
  label: string;
  efforts: string[];
}

export interface DroidReasoningStatus {
  models: DroidReasoningModel[];
  defaults: Record<string, string>;
}

interface IntegrationStateListEnvelope {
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
  deletable: boolean;
  profileId?: number;
}

export interface IntegrationJournalEnvelope {
  operations: IntegrationJournalRow[];
}

interface IntegrationMutationResult {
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

type IntegrationToggleResult = IntegrationMutationResult & { results?: AsideProfileOutcome[] };
type IntegrationRestoreResult = IntegrationMutationResult;
export type IntegrationPlanOperation = ClientPlanOperation;
export type IntegrationPlanChangeKind = IntegrationMutationPlan["changes"][number]["kind"];
export type IntegrationPlanForeignEdit = IntegrationMutationPlan["foreignEdit"];
export type IntegrationPlanBinding = ClientPlanBinding;

interface ToggleIntegrationOptions {
  enabled: boolean;
  signal?: AbortSignal;
  overwriteConflict?: boolean;
  profileId?: number;
  binding?: IntegrationPlanBinding;
  droidReasoningDefaults?: Record<string, string>;
  /** A named Hermes profile; omitted for the default profile. */
  hermesProfile?: string;
}

interface RestoreIntegrationOptions {
  opId: string;
  confirmDrift?: boolean;
  signal?: AbortSignal;
  profileId?: number;
  binding: IntegrationPlanBinding;
  hermesProfile?: string;
}

type IntegrationRefusalCode =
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

interface IntegrationErrorEnvelope {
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

type IntegrationErrorBody = IntegrationErrorEnvelope | IntegrationRefusalEnvelope;

const REFUSAL_CODES: ReadonlySet<string> = new Set<IntegrationRefusalCode>([
  "integration_unsafe",
  "integration_conflict",
  "integration_drift_confirmation_required",
  "integration_snapshot_expired",
  "integration_mutation_failed",
]);
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidPreviewResponse(): IntegrationApiError {
  return new IntegrationApiError(502, { code: "invalid_integration_preview_response" });
}

function matchesEnum(allowed: ReadonlySet<string>, value: unknown): boolean {
  return allowed.has(String(value));
}

export function parseIntegrationMutationPlan(value: unknown): IntegrationMutationPlan {
  const plan = readIntegrationPlan(value, matchesEnum);
  if (!plan) throw invalidPreviewResponse();
  return plan;
}

/** Writer refusals are identified by their canonical reason, never by state. */
export function isIntegrationRefusalEnvelope(body: unknown): body is IntegrationRefusalEnvelope {
  if (!isRecord(body) || !matchesEnum(INTEGRATION_REFUSAL_REASONS, body.reason)) return false;
  return typeof body.error === "string"
    && matchesEnum(REFUSAL_CODES, body.code)
    && FILE_INTEGRATION_CLIENTS.includes(body.clientId as FileIntegrationClientId)
    && matchesEnum(INTEGRATION_STATES, body.state)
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

/** The selected configuration: an Aside account, a named Hermes profile, or the client's only one. */
function targetOf(client: FileIntegrationClientId, profileId?: number, hermesProfile?: string): FileClientTarget {
  if (profileId !== undefined && (client !== "aside" || !Number.isSafeInteger(profileId) || profileId < 0)) {
    throw new IntegrationApiError(400, { code: "invalid_aside_profile" });
  }
  if (hermesProfile !== undefined && client !== "hermes") throw new IntegrationApiError(400, { code: "invalid_hermes_profile" });
  return { clientId: client, profile: profileId ?? hermesProfile };
}

/** History operations are found by ID. Only a store of its own has to be named beside it. */
function historyTargetOf(profileId?: number, hermesProfile?: string): FileClientTarget | null {
  if (profileId !== undefined) return targetOf("aside", profileId);
  return hermesProfile === undefined ? null : targetOf("hermes", undefined, hermesProfile);
}

function invalidHermesResponse(): IntegrationApiError {
  return new IntegrationApiError(502, { code: "invalid_hermes_profile_response" });
}

export async function loadIntegrationStates(apiBase: string, signal?: AbortSignal) {
  return readResponse<IntegrationStateListEnvelope>(
    await sendClientRequest(apiBase, fileClientsRequest(), signal),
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
    await sendClientRequest(apiBase, fileClientRequest(targetOf(client, profileId, hermesProfile)), signal),
  );
  if (hermesProfile !== undefined && result.hermesProfile !== hermesProfile) throw invalidHermesResponse();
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
  const target = client === undefined ? historyTargetOf(profileId, hermesProfile) : targetOf(client, profileId, hermesProfile);
  const result = await readResponse<IntegrationJournalEnvelope>(await sendClientRequest(apiBase, fileHistoryRequest(target), signal));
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
  const request = filePreviewRequest(targetOf(client, profileId, hermesProfile), {
    operation, ...(client === "droid" ? { droidReasoningDefaults } : {}),
  });
  const plan = parseIntegrationMutationPlan(await readResponse<unknown>(await sendClientRequest(apiBase, request, signal)));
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
  const request = fileRestorePreviewRequest(historyTargetOf(profileId, hermesProfile), { opId, confirmDrift });
  const plan = parseIntegrationMutationPlan(await readResponse<unknown>(await sendClientRequest(apiBase, request, signal)));
  if (plan.operation !== "restore" || plan.profileId !== profileId) throw invalidPreviewResponse();
  return plan;
}

export async function recoverIntegration(
  apiBase: string,
  client: FileIntegrationClientId,
  { profileId, hermesProfile, signal }: { profileId?: number; hermesProfile?: string; signal?: AbortSignal } = {},
): Promise<IntegrationRecoveryResult> {
  const request = fileRecoverRequest(targetOf(client, profileId, hermesProfile));
  const result = await readResponse<IntegrationRecoveryResult>(await sendClientRequest(apiBase, request, signal));
  if (profileId !== undefined && result.profileId !== profileId) throw new IntegrationApiError(502, { code: "invalid_aside_profile_response" });
  return result;
}

export async function toggleIntegration(apiBase: string, client: FileIntegrationClientId, options: ToggleIntegrationOptions) {
  const { enabled, signal, overwriteConflict, profileId, binding, droidReasoningDefaults, hermesProfile } = options;
  const request = fileSwitchRequest(targetOf(client, profileId, hermesProfile), {
    enabled, overwriteConflict, binding, ...(client === "droid" ? { droidReasoningDefaults } : {}),
  });
  const expectedOperation: IntegrationPlanOperation = enabled ? (overwriteConflict ? "overwrite" : "apply") : "disable";
  let result: IntegrationToggleResult | { ok: false; message?: string; results?: unknown };
  try {
    result = await readResponse<IntegrationToggleResult | { ok: false; message?: string; results?: unknown }>(
      await sendClientRequest(apiBase, request, signal),
    );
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
    result = await readResponse<IntegrationRestoreResult>(await sendClientRequest(
      apiBase, fileRestoreRequest(historyTargetOf(profileId, hermesProfile), { opId, confirmDrift, binding }), signal,
    ));
  } catch (error) {
    if (error instanceof IntegrationApiError && error.stalePlan
      && (error.stalePlan.operation !== "restore" || error.stalePlan.profileId !== profileId)) throw invalidPreviewResponse();
    throw error;
  }
  if (profileId !== undefined && result.profileId !== profileId) throw new IntegrationApiError(502, { code: "invalid_aside_profile_response" });
  return result;
}

/** Retire one rollback row. */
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
    await sendClientRequest(apiBase, fileHistoryRemoveRequest(historyTargetOf(profileId, hermesProfile), opId), signal),
  );
  if (profileId !== undefined && result.profileId !== profileId) throw new IntegrationApiError(502, { code: "invalid_aside_profile_response" });
  return result;
}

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
