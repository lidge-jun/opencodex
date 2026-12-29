import { NATIVE_CLIENT_IDS, nativeClientsRequest, nativeSwitchRequest, type NativeClientId } from "../../../../src/integrations/client-contract";
import type { NativeRecovery } from "../../../../src/integrations/native-recovery";
import type { UnifiedIntegrationState } from "../../../../src/integrations/unified-state";
import { readJsonIfOk } from "../../fetch-json";
import { sendClientRequest } from "./client-request";

export type NativeIntegrationClientId = NativeClientId;
export type NativeIntegrationState = "absent" | "current" | "stale" | "unsafe";
export type NativeSafetyState = "absent" | "current" | "unsafe";
export type NativeRefusalReason =
  | "not_installed"
  | "orphaned_marker"
  | "home_mismatch"
  | "config_busy"
  | "write_failed"
  | "metadata_unreadable"
  | "cleanup_incomplete"
  | "desired_state_changed";

export interface NativeStatus {
  clientId: NativeIntegrationClientId;
  state: NativeIntegrationState;
  unifiedState?: UnifiedIntegrationState;
  safetyState?: NativeSafetyState;
  installed: boolean;
  configPath: string;
  desiredEnabled: boolean;
  disableBlocked: { reason: NativeRefusalReason; message: string } | null;
  /** Why the state is `recovering`, and what to do about it. Render it with recoveryText. */
  recovery?: NativeRecovery;
  /** The same in English, for a code this page does not know. */
  recoveryReason?: string;
}

export interface NativeStatusListEnvelope {
  clients: NativeStatus[];
}

export interface NativeToggleEnvelope {
  ok: true;
  clientId: NativeIntegrationClientId;
  changed: boolean;
  state: NativeSafetyState;
  message: string;
  desiredEnabled: boolean;
  reason?: string;
}

export interface NativeRefusalEnvelope {
  error: string;
  code: "native_integration_refused" | "native_integration_failed";
  clientId: NativeIntegrationClientId;
  reason: NativeRefusalReason;
  message: string;
  desiredEnabled?: boolean;
  residualPaths?: string[];
}

export interface NativeErrorEnvelope {
  error?: string;
  code?: string;
  clientId?: NativeIntegrationClientId;
  reason?: string;
  message?: string;
}

export type NativeErrorBody = NativeErrorEnvelope | NativeRefusalEnvelope;

const NATIVE_CLIENTS: ReadonlySet<string> = new Set(NATIVE_CLIENT_IDS);
const NATIVE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "native_integration_refused",
  "native_integration_failed",
]);
const NATIVE_REFUSAL_REASONS: ReadonlySet<string> = new Set<NativeRefusalReason>([
  "not_installed",
  "orphaned_marker",
  "home_mismatch",
  "config_busy",
  "write_failed",
  "metadata_unreadable",
  "cleanup_incomplete",
  "desired_state_changed",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Native refusals omit the file-writer state and use their own client/code vocabulary. */
export function isNativeRefusalEnvelope(body: unknown): body is NativeRefusalEnvelope {
  if (!isRecord(body)) return false;
  return typeof body.error === "string"
    && NATIVE_REFUSAL_CODES.has(String(body.code))
    && NATIVE_CLIENTS.has(String(body.clientId))
    && NATIVE_REFUSAL_REASONS.has(String(body.reason))
    && typeof body.message === "string";
}

export class NativeApiError extends Error {
  readonly refusal: NativeRefusalEnvelope | null;
  readonly status: number;
  readonly body: NativeErrorBody;

  constructor(status: number, body: NativeErrorBody) {
    const refusal = isNativeRefusalEnvelope(body) ? body : null;
    super(refusal?.message ?? body.error ?? body.message ?? String(status));
    this.name = "NativeApiError";
    this.status = status;
    this.body = body;
    this.refusal = refusal;
  }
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

async function readErrorBody(response: Response): Promise<NativeErrorEnvelope> {
  try {
    const body = await response.json() as unknown;
    return isRecord(body) ? body as NativeErrorEnvelope : {};
  } catch {
    return {};
  }
}

async function readToggleResponse(response: Response): Promise<NativeToggleEnvelope> {
  if (!response.ok) {
    throw new NativeApiError(response.status, await readErrorBody(response));
  }
  const body = await readJsonIfOk<NativeToggleEnvelope>(response);
  if (body == null) throw new NativeApiError(response.status, {});
  return body;
}

/** Status probes are optional overview evidence: one failed read must not take down the grid. */
export function loadNativeIntegrations(apiBase: string, signal?: AbortSignal) {
  return readOptional<NativeStatusListEnvelope>(sendClientRequest(apiBase, nativeClientsRequest(), signal));
}

export async function toggleNativeIntegration(
  apiBase: string,
  client: NativeIntegrationClientId,
  enabled: boolean,
  signal?: AbortSignal,
) {
  return readToggleResponse(await sendClientRequest(apiBase, nativeSwitchRequest(client, enabled), signal));
}
