/**
 * The Colab REST API (`colaboratory.googleapis.com/v1beta`) as the signed-in Google account.
 *
 * Every call asks for a token at the moment it is sent and sends it to this one origin only.
 * Failures become a `ColabApiError` with a closed code and fixed text. Google's own error text is
 * never passed on; of its structured details only the reason constant and a checked link survive.
 */
import { readBoundedResponseBody } from "../lib/bounded-body";
import { getLoginOnlyAccessSnapshot, OAuthLoginRequiredError, publicOAuthAuthenticationErrorMessage, type OAuthAccessSnapshot } from "../oauth/index";
import { getCredential } from "../oauth/store";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import { readColabClient, summarizeColabClient } from "./state";

const API_BASE = "https://colaboratory.googleapis.com/v1beta";
const API_SERVICE = "colaboratory.googleapis.com";
const REQUEST_TIMEOUT_MS = 20_000;
const RESPONSE_MAX_BYTES = 256 * 1024;
const CONSOLE_HOSTS: ReadonlySet<string> = new Set(["console.cloud.google.com", "console.developers.google.com"]);

const messages = {
  not_signed_in: "Not signed in to Google Colab. Run: ocx login google-colab",
  sign_in_again: "The Google Colab sign-in expired or was withdrawn. Sign in again with: ocx login google-colab",
  sign_in_failed: "The Google Colab sign-in could not be renewed.",
  api_not_enabled: "The Colab API is not enabled in the Google Cloud project that the Google client belongs to. Enable it there, wait a few minutes and try again.",
  quota: "Google's request limit for the Colab API is reached. Wait a minute and try again.",
  permission_denied: "Google refused this account or this client access to the Colab API.",
  unavailable: "The Colab API is not available right now. Try again later.",
  unreachable: "Google could not be reached. Check the network connection of the machine that runs OpenCodex.",
  unexpected_response: "The Colab API sent an answer OpenCodex does not understand.",
} as const;

export type ColabApiErrorCode = keyof typeof messages;

export interface ColabApiErrorFacts {
  httpStatus?: number;
  /** Google's `ErrorInfo.reason`, an UPPER_SNAKE_CASE constant. */
  reason?: string;
  /** Page that enables the API, for `api_not_enabled` only. */
  enableUrl?: string;
  /** Replaces the text for `sign_in_failed` with the shared public sign-in error text. */
  message?: string;
}

export class ColabApiError extends Error {
  readonly httpStatus?: number;
  readonly reason?: string;
  readonly enableUrl?: string;

  constructor(readonly code: ColabApiErrorCode, facts: ColabApiErrorFacts = {}) {
    super(facts.message ?? messages[code]);
    this.name = "ColabApiError";
    this.httpStatus = facts.httpStatus;
    this.reason = facts.reason;
    this.enableUrl = facts.enableUrl;
  }
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function accessSnapshot(rejected?: OAuthAccessSnapshot): Promise<OAuthAccessSnapshot> {
  try {
    return await getLoginOnlyAccessSnapshot(GOOGLE_COLAB_PROVIDER_ID, rejected);
  } catch (error) {
    if (error instanceof OAuthLoginRequiredError) {
      throw new ColabApiError(getCredential(GOOGLE_COLAB_PROVIDER_ID) ? "sign_in_again" : "not_signed_in");
    }
    if (isTransportError(error)) throw new ColabApiError("unreachable");
    throw new ColabApiError("sign_in_failed", { message: publicOAuthAuthenticationErrorMessage(error) });
  }
}

/** fetch() reports a refused connection or a DNS failure as a TypeError with a string code. */
function isTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || error.name === "AbortError"
    || (error instanceof TypeError && typeof (error as { code?: unknown }).code === "string");
}

async function send(path: string, accessToken: string, signal: AbortSignal): Promise<Response> {
  try {
    return await fetch(`${API_BASE}/${path}`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
      // A redirect would carry the bearer to an address nobody approved.
      redirect: "manual",
      signal,
    });
  } catch {
    // Not chained as a cause: a transport error can describe the request that carried the token.
    throw new ColabApiError("unreachable");
  }
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  try {
    const body = await readBoundedResponseBody(response, { signal, maxBytes: RESPONSE_MAX_BYTES });
    return body.displaySafe && !body.truncated ? JSON.parse(body.text) as unknown : undefined;
  } catch {
    // An unreadable or non-JSON body is reported by the caller from the status alone.
    return undefined;
  }
}

/** Only a Google Cloud console page of this very API may be shown as the link to open. */
function checkedEnableUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" && CONSOLE_HOSTS.has(url.host) && !url.username && !url.password
    && url.pathname.includes(API_SERVICE) ? url.href : undefined;
}

function fallbackEnableUrl(): string {
  const { projectNumber } = summarizeColabClient(readColabClient());
  return `https://console.cloud.google.com/apis/library/${API_SERVICE}${projectNumber ? `?project=${projectNumber}` : ""}`;
}

/** Map a refusal from Google (`google.rpc.Status` with `ErrorInfo` and `Help` details). */
export function colabErrorFromResponse(httpStatus: number, body: unknown): ColabApiError {
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  const details = Array.isArray(error.details) ? error.details.filter(isRecord) : [];
  const info = details.find(detail => typeof detail.reason === "string");
  const reason = typeof info?.reason === "string" && /^[A-Z][A-Z0-9_]{0,62}$/.test(info.reason) ? info.reason : undefined;
  const facts = { httpStatus, ...(reason ? { reason } : {}) };
  if (reason === "SERVICE_DISABLED" || reason === "API_DISABLED") {
    const metadata = isRecord(info?.metadata) ? info.metadata : {};
    const helpUrls = details.flatMap(detail => Array.isArray(detail.links) ? detail.links.filter(isRecord).map(link => link.url) : []);
    const enableUrl = [metadata.activationUrl, ...helpUrls].map(checkedEnableUrl).find(url => url !== undefined);
    return new ColabApiError("api_not_enabled", { ...facts, enableUrl: enableUrl ?? fallbackEnableUrl() });
  }
  if (httpStatus === 401 || reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT") return new ColabApiError("sign_in_again", facts);
  if (httpStatus === 429 || error.status === "RESOURCE_EXHAUSTED") return new ColabApiError("quota", facts);
  if (httpStatus === 403) return new ColabApiError("permission_denied", facts);
  if (httpStatus >= 500) return new ColabApiError("unavailable", facts);
  return new ColabApiError("unexpected_response", facts);
}

async function colabGet(path: string, signal?: AbortSignal): Promise<JsonRecord> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let snapshot = await accessSnapshot();
  let response = await send(path, snapshot.accessToken, requestSignal);
  if (response.status === 401) {
    // A token can be withdrawn before it expires. Renew it once; a second refusal is final.
    await response.body?.cancel();
    snapshot = await accessSnapshot(snapshot);
    response = await send(path, snapshot.accessToken, requestSignal);
  }
  const body = await readJson(response, requestSignal);
  if (!response.ok) throw colabErrorFromResponse(response.status, body);
  if (!isRecord(body)) throw new ColabApiError("unexpected_response", { httpStatus: response.status });
  return body;
}

export type ColabPlan = "free" | "pro" | "pro_plus" | "unknown";

const PLANS: Readonly<Record<string, ColabPlan>> = {
  SUBSCRIPTION_TIER_FREE: "free",
  SUBSCRIPTION_TIER_PRO: "pro",
  SUBSCRIPTION_TIER_PRO_PLUS: "pro_plus",
};

export async function getColabPlan(signal?: AbortSignal): Promise<ColabPlan> {
  const { tier } = await colabGet("subscription", signal);
  return typeof tier === "string" && Object.hasOwn(PLANS, tier) ? PLANS[tier]! : "unknown";
}

export interface ColabRuntimeSpec {
  variant: "CPU" | "GPU" | "TPU";
  /** Google's model name, for example "T4". Null for a CPU runtime. */
  accelerator: string | null;
  highMemory: boolean;
  eligible: boolean;
}

const VARIANTS: Readonly<Record<string, ColabRuntimeSpec["variant"]>> = {
  VARIANT_CPU: "CPU",
  VARIANT_GPU: "GPU",
  VARIANT_TPU: "TPU",
};

function runtimeSpec(value: unknown): ColabRuntimeSpec[] {
  const key = isRecord(value) && isRecord(value.key) ? value.key : undefined;
  if (!isRecord(value) || !key) return [];
  const variant = typeof key.variant === "string" && Object.hasOwn(VARIANTS, key.variant) ? VARIANTS[key.variant] : undefined;
  if (!variant || (key.shape !== "SHAPE_STANDARD" && key.shape !== "SHAPE_HIGHMEM")) return [];
  const model = typeof key.accelerator === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(key.accelerator) ? key.accelerator : undefined;
  if (variant !== "CPU" && (!model || model === "NONE")) return [];
  return [{
    variant,
    accelerator: variant === "CPU" ? null : model!,
    highMemory: key.shape === "SHAPE_HIGHMEM",
    // Google leaves a false boolean out of its JSON.
    eligible: value.eligible === true,
  }];
}

/** Every runtime type Colab offers, with whether this account may use it. Rows it cannot name are left out. */
export async function listColabRuntimeSpecs(signal?: AbortSignal): Promise<ColabRuntimeSpec[]> {
  const { runtimeSpecs } = await colabGet("runtimespecs", signal);
  return Array.isArray(runtimeSpecs) ? runtimeSpecs.flatMap(runtimeSpec) : [];
}
