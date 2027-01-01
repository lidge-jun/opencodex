import { readBoundedResponseBody, type BoundedBodyResult } from "../lib/bounded-body";
import { codexAccountFetch } from "./account-egress-runtime";
import { recordDiscoveredNativeModels, validateDiscoveredNativeRows } from "./catalog/discovered-natives";
import { BUILT_IN_NATIVE_OPENAI_MODELS } from "./catalog/native-models";
import { ACCOUNT_GATED_NATIVE_MODEL_MINIMUM_CLIENT_VERSIONS, compareClientVersions } from "./entitlement-client-version";
import {
  type CodexModelEntitlementCredentialSnapshot,
  credentialFingerprint,
  DIRECT_CALLER_ACCOUNT_PREFIX,
} from "./entitlement-credentials";

const CODEX_MODELS_ENDPOINT = "https://chatgpt.com/backend-api/codex/models";
export const MODEL_ROSTER_TTL_MS = 5 * 60_000;
const MODEL_ROSTER_FAILURE_TTL_MS = 15_000;
const MODEL_ROSTER_TIMEOUT_MS = 8_000;
const MODEL_ROSTER_MAX_BYTES = 2 * 1024 * 1024;

export type CodexModelEntitlementProvenance =
  | { readonly kind: "parsed-empty" }
  | { readonly kind: "http-error"; readonly httpStatus: number }
  | { readonly kind: "network-error" }
  | { readonly kind: "timeout" }
  | { readonly kind: "unparseable" };

export interface CachedAccountModels {
  readonly credentialIdentity: string;
  /** Process-local evidence for operations that require the exact outbound token. */
  readonly credentialFingerprint?: string;
  // Upstream filters the roster by version, so another version cannot use this entry.
  readonly clientVersion: string;
  readonly expiresAt: number;
  readonly models: ReadonlySet<string>;
  readonly accessProgramsByModel?: ReadonlyMap<string, CodexAvailableAccessPrograms>;
  readonly availabilityNuxByModel?: ReadonlyMap<string, { message: string }>;
  readonly ultraFastModels?: ReadonlySet<string>;
  readonly capabilitiesByModel?: ReadonlyMap<string, NativeRosterCapabilities>;
  readonly confirmed: boolean;
  readonly provenance?: CodexModelEntitlementProvenance;
}

export type CodexAvailableAccessPrograms = Readonly<Record<string, readonly string[]>> | null;

export interface NativeRosterCapabilities {
  supports_reasoning_effort_updates?: boolean;
  supports_experimental_context?: boolean;
  context_window?: number;
  max_context_window?: number;
}

function nativeRosterCapabilities(row: Record<string, unknown>): NativeRosterCapabilities {
  const capabilities: NativeRosterCapabilities = {};
  for (const field of ["supports_reasoning_effort_updates", "supports_experimental_context"] as const) {
    if (typeof row[field] === "boolean") capabilities[field] = row[field];
  }
  for (const field of ["context_window", "max_context_window"] as const) {
    const value = row[field];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) capabilities[field] = value;
  }
  if (capabilities.context_window !== undefined && capabilities.max_context_window !== undefined
    && capabilities.context_window > capabilities.max_context_window) {
    delete capabilities.context_window;
    delete capabilities.max_context_window;
  }
  return capabilities;
}

const AVAILABILITY_MESSAGE_MAX_CODE_UNITS = 2_000;
// Codex parses the catalog with a strict JSON reader that rejects a lone surrogate escape.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Trim and cap a prompt without leaving half of a surrogate pair at the cut or anywhere else. */
function boundedAvailabilityMessage(message: string): string {
  return message.trim().slice(0, AVAILABILITY_MESSAGE_MAX_CODE_UNITS).replace(LONE_SURROGATE, "").trim();
}

/** Keep valid roster slugs while dropping malformed program and availability metadata. */
export function parseAccountModels(body: BoundedBodyResult): {
  discoveredRows: Record<string, unknown>[];
  ultraFastModels: ReadonlySet<string>;
  models: ReadonlySet<string>;
  accessProgramsByModel: ReadonlyMap<string, CodexAvailableAccessPrograms>;
  availabilityNuxByModel: ReadonlyMap<string, { message: string }>;
  capabilitiesByModel: ReadonlyMap<string, NativeRosterCapabilities>;
} | null {
  if (!body.displaySafe || body.truncated) return null;
  try {
    const payload = JSON.parse(body.text) as { models?: unknown };
    if (!Array.isArray(payload.models)) return null;
    const accessProgramsByModel = new Map<string, CodexAvailableAccessPrograms>();
    const availabilityNuxByModel = new Map<string, { message: string }>();
    const capabilitiesByModel = new Map<string, NativeRosterCapabilities>();
    const ultraFastModels = new Set<string>();
    const models = payload.models.flatMap(entry => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const row = entry as Record<string, unknown>;
      if (typeof row.slug !== "string" || row.supported_in_api !== true || row.visibility === "hide") return [];
      if ((Array.isArray(row.service_tiers) && row.service_tiers.some(tier => tier?.id === "ultrafast"))
        || (Array.isArray(row.additional_speed_tiers) && row.additional_speed_tiers.includes("ultrafast"))) {
        ultraFastModels.add(row.slug);
      }
      if (BUILT_IN_NATIVE_OPENAI_MODELS.includes(row.slug)) capabilitiesByModel.set(row.slug, nativeRosterCapabilities(row));
      const nux = row.availability_nux;
      if (nux && typeof nux === "object" && !Array.isArray(nux)) {
        const message = (nux as { message?: unknown }).message;
        const bounded = typeof message === "string" ? boundedAvailabilityMessage(message) : "";
        if (bounded) availabilityNuxByModel.set(row.slug, { message: bounded });
      }
      const programs = row.available_access_programs;
      if (programs === null) accessProgramsByModel.set(row.slug, null);
      else if (programs && typeof programs === "object" && !Array.isArray(programs)) {
        const record = programs as Record<string, unknown>;
        if (Array.isArray(record.cyber) && record.cyber.every(item => typeof item === "string")) {
          const validPrograms = Object.fromEntries(Object.entries(record).filter(([, value]) =>
            Array.isArray(value) && value.every(item => typeof item === "string"))) as Record<string, string[]>;
          accessProgramsByModel.set(row.slug, validPrograms);
        }
      }
      return [row.slug];
    });
    return { models: new Set(models), ultraFastModels, accessProgramsByModel, availabilityNuxByModel, capabilitiesByModel,
      discoveredRows: validateDiscoveredNativeRows(payload.models) };
  } catch {
    return null;
  }
}

export function rosterTimeout(controller: AbortController): ReturnType<typeof setTimeout> {
  return setTimeout(() => controller.abort(new DOMException("Codex model discovery timed out", "TimeoutError")), MODEL_ROSTER_TIMEOUT_MS);
}

export function requestModelRoster(
  credential: CodexModelEntitlementCredentialSnapshot,
  fetcher: typeof fetch,
  clientVersion: string,
  signal: AbortSignal,
  etag?: string,
): Promise<Response> {
  const headers = new Headers({ Authorization: `Bearer ${credential.accessToken}`, Accept: "application/json" });
  if (credential.chatgptAccountId) headers.set("ChatGPT-Account-Id", credential.chatgptAccountId);
  if (etag) headers.set("If-None-Match", etag);
  // Direct bearers use the process-wide route.
  const accountId = credential.accountId.startsWith(DIRECT_CALLER_ACCOUNT_PREFIX) ? null : credential.accountId;
  const url = `${CODEX_MODELS_ENDPOINT}?client_version=${encodeURIComponent(clientVersion)}`;
  return codexAccountFetch(accountId, { base: fetcher })(url, { headers, redirect: "error", signal });
}

export function readRosterBody(response: Response, signal: AbortSignal): Promise<BoundedBodyResult> {
  return readBoundedResponseBody(response, { signal, maxBytes: MODEL_ROSTER_MAX_BYTES, fatalUtf8: true });
}

function unconfirmedAccountModels(
  credential: CodexModelEntitlementCredentialSnapshot,
  clientVersion: string,
  now: number,
  provenance: CodexModelEntitlementProvenance,
): CachedAccountModels {
  return {
    credentialIdentity: credential.credentialIdentity,
    credentialFingerprint: credentialFingerprint(credential),
    clientVersion,
    expiresAt: now + MODEL_ROSTER_FAILURE_TTL_MS,
    models: new Set(),
    confirmed: false,
    provenance,
  };
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

/** Fetch one bounded, version-scoped roster; failures and empty results remain unconfirmed for a short retry. */
export async function fetchAccountModels(
  credential: CodexModelEntitlementCredentialSnapshot,
  fetcher: typeof fetch,
  now: number,
  clientVersion: string,
): Promise<CachedAccountModels> {
  const controller = new AbortController();
  const timer = rosterTimeout(controller);
  try {
    const response = await requestModelRoster(credential, fetcher, clientVersion, controller.signal);
    if (!response.ok) {
      return unconfirmedAccountModels(credential, clientVersion, now, {
        kind: "http-error",
        httpStatus: response.status,
      });
    }
    const parsed = parseAccountModels(await readRosterBody(response, controller.signal));
    if (parsed === null) {
      return unconfirmedAccountModels(credential, clientVersion, now, { kind: "unparseable" });
    }
    const { models, accessProgramsByModel, availabilityNuxByModel } = parsed;
    if (!models.size) {
      return unconfirmedAccountModels(credential, clientVersion, now, { kind: "parsed-empty" });
    }
    recordDiscoveredNativeModels(parsed.discoveredRows, clientVersion, now);
    // A caller below the version floor cannot establish a denial by omission.
    const hasUnknownGatedAbsence = [...ACCOUNT_GATED_NATIVE_MODEL_MINIMUM_CLIENT_VERSIONS]
      .some(([modelId, minimum]) => (
        !models.has(modelId) && compareClientVersions(clientVersion, minimum) < 0
      ));
    return {
      credentialIdentity: credential.credentialIdentity,
      clientVersion,
      expiresAt: now + (hasUnknownGatedAbsence ? MODEL_ROSTER_FAILURE_TTL_MS : MODEL_ROSTER_TTL_MS),
      models,
      accessProgramsByModel,
      availabilityNuxByModel,
      ultraFastModels: parsed.ultraFastModels,
      capabilitiesByModel: parsed.capabilitiesByModel,
      confirmed: true,
      credentialFingerprint: credentialFingerprint(credential),
    };
  } catch (error) {
    const provenance = isTimeoutError(error) || isTimeoutError(controller.signal.reason)
      ? { kind: "timeout" } as const
      : { kind: "network-error" } as const;
    return unconfirmedAccountModels(credential, clientVersion, now, provenance);
  } finally {
    clearTimeout(timer);
  }
}
