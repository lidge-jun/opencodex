/**
 * The Colab REST API (`colaboratory.googleapis.com/v1beta`) as the signed-in Google account.
 *
 * Every call asks for a token at the moment it is sent and sends it to this one origin only.
 * Failures become a `ColabApiError` with a closed code and fixed text. Google's own error text is
 * never passed on; of its structured details only the reason constant and a checked link survive.
 * An answer about a runtime also carries a token for that runtime. Each function here names the
 * fields it returns, and only `getColabConnection` returns that token.
 */
import { readBoundedResponseBody } from "../lib/bounded-body";
import { getLoginOnlyAccessSnapshot, OAuthLoginRequiredError, publicOAuthAuthenticationErrorMessage, type OAuthAccessSnapshot } from "../oauth/index";
import { getAccountCredential, getAccountSet, listAccounts } from "../oauth/store";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import { readColabClient, summarizeColabClient } from "./state";

const API_BASE = "https://colaboratory.googleapis.com/v1beta";
const API_SERVICE = "colaboratory.googleapis.com";
const REQUEST_TIMEOUT_MS = 20_000;
/** Google may answer a creation only once the runtime runs. */
const CREATE_TIMEOUT_MS = 120_000;
const RESPONSE_MAX_BYTES = 256 * 1024;
const CONSOLE_HOSTS: ReadonlySet<string> = new Set(["console.cloud.google.com", "console.developers.google.com"]);

const messages = {
  not_signed_in: "Not signed in to Google Colab. Run: ocx login google-colab",
  sign_in_again: "The Google Colab sign-in expired or was withdrawn. Sign in again with: ocx login google-colab",
  sign_in_failed: "The Google Colab sign-in could not be renewed.",
  account_changed: "The Google Colab sign-in this was started with has ended, so it cannot be reached any more.",
  api_not_enabled: "The Colab API is not enabled in the Google Cloud project that the Google client belongs to. Enable it there, wait a few minutes and try again.",
  quota: "Google's request limit for the Colab API is reached. Wait a minute and try again.",
  no_capacity: "Google refused to start this runtime and did not say why. It is one of three: no such machine is free now (try other hardware, or the same in a few minutes); too many runtimes are active on the account (colab_status counts them: use a running one, or stop one of yours); or the plan's paid units are used up (CPU may still work, and the user can see the units in Colab).",
  permission_denied: "Google refused this account or this client access to the Colab API.",
  unavailable: "The Colab API is not available right now. Try again later.",
  unreachable: "Google could not be reached. Check the network connection of the machine that runs OpenCodex.",
  unexpected_response: "The Colab API sent an answer OpenCodex does not understand.",
} as const;

export type ColabApiErrorCode = keyof typeof messages;

export interface ColabApiErrorFacts {
  httpStatus?: number;
  /** Google's status name, for example "DEADLINE_EXCEEDED". */
  status?: string;
  /** Google's `ErrorInfo.reason`, an UPPER_SNAKE_CASE constant. */
  reason?: string;
  /** Page that enables the API, for `api_not_enabled` only. */
  enableUrl?: string;
  /** Replaces the text of the code. It must be as fixed as that one. */
  message?: string;
}

export class ColabApiError extends Error {
  readonly httpStatus?: number;
  readonly status?: string;
  readonly reason?: string;
  readonly enableUrl?: string;

  constructor(readonly code: ColabApiErrorCode, facts: ColabApiErrorFacts = {}) {
    super(facts.message ?? messages[code]);
    this.name = "ColabApiError";
    this.httpStatus = facts.httpStatus;
    this.status = facts.status;
    this.reason = facts.reason;
    this.enableUrl = facts.enableUrl;
  }
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function accessSnapshot(account: string, rejected?: OAuthAccessSnapshot): Promise<OAuthAccessSnapshot> {
  try {
    return await getLoginOnlyAccessSnapshot(GOOGLE_COLAB_PROVIDER_ID, rejected ?? { accountId: account });
  } catch (error) {
    if (error instanceof OAuthLoginRequiredError) {
      throw new ColabApiError(getAccountCredential(GOOGLE_COLAB_PROVIDER_ID, account) ? "sign_in_again" : "account_changed");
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

/** Names the Google account in use, which new work goes to, without saying which one it is. Null while signed out. */
export function currentColabAccount(): string | null {
  return getAccountSet(GOOGLE_COLAB_PROVIDER_ID)?.activeAccountId ?? null;
}

/**
 * The saved accounts. OpenCodex looks after the runtimes of each one, also of those not in use. The
 * value is another one after each sign-in, also after one in another process.
 */
export function savedColabAccounts(): ReadonlyMap<string, string | undefined> {
  return new Map(listAccounts(GOOGLE_COLAB_PROVIDER_ID).map(account => [account.id, account.loginId]));
}

/**
 * Send one request with a fresh token of `account` and of no other one: Google would answer that the
 * runtime does not exist, and OpenCodex would then forget one that runs. A token can be withdrawn
 * before it expires, so a 401 renews it once; a second refusal is final.
 */
export async function sendWithColabToken(send: (accessToken: string) => Promise<Response>, account: string): Promise<Response> {
  const snapshot = await accessSnapshot(account);
  const response = await send(snapshot.accessToken);
  if (response.status !== 401) return response;
  await response.body?.cancel();
  return send((await accessSnapshot(account, snapshot)).accessToken);
}

/** `fetch` for Google's addresses. Its failure says nothing: a transport error can describe the request that carried the token. */
export async function fetchFromGoogle(url: string, init: BunFetchRequestInit): Promise<Response> {
  try {
    // A redirect would carry the token to an address nobody approved.
    return await fetch(url, { ...init, redirect: "manual" });
  } catch {
    throw new ColabApiError("unreachable");
  }
}

export async function readGoogleJson(response: Response, signal: AbortSignal): Promise<unknown> {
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

const RPC_STATUS_BY_NUMBER: Readonly<Record<number, string>> = {
  1: "CANCELLED", 3: "INVALID_ARGUMENT", 4: "DEADLINE_EXCEEDED", 5: "NOT_FOUND", 6: "ALREADY_EXISTS", 7: "PERMISSION_DENIED",
  8: "RESOURCE_EXHAUSTED", 9: "FAILED_PRECONDITION", 10: "ABORTED", 13: "INTERNAL", 14: "UNAVAILABLE", 16: "UNAUTHENTICATED",
};
const RPC_STATUS_BY_HTTP: Readonly<Record<number, string>> = {
  400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 408: "DEADLINE_EXCEEDED",
  429: "RESOURCE_EXHAUSTED", 500: "INTERNAL", 502: "UNAVAILABLE", 503: "UNAVAILABLE", 504: "DEADLINE_EXCEEDED",
};
const RPC_STATUS_NAMES = new Set(Object.values(RPC_STATUS_BY_NUMBER));
const RPC_STATUS_IN_TEXT = new RegExp(`\\b(?:${[...RPC_STATUS_NAMES].join("|")})\\b`);
/** The same names as prose. Single common words count only at the start, where a status stands. */
const RPC_STATUS_AS_PROSE = /\b(?:DEADLINE_EXCEEDED|NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|INVALID_ARGUMENT)\b|^(?:ABORTED|UNAVAILABLE|UNAUTHENTICATED)\b/;
/** The sentences Google's services use without a name. A failed tool call often has nothing else. */
const RPC_STATUS_BY_SENTENCE: readonly (readonly [RegExp, string])[] = [
  [/^Requested entity was not found/i, "NOT_FOUND"],
  [/^Requested entity already exists/i, "ALREADY_EXISTS"],
  [/^Precondition check failed/i, "FAILED_PRECONDITION"],
  [/^(?:Quota exceeded|Resource has been exhausted)/i, "RESOURCE_EXHAUSTED"],
  [/^The caller does not have permission/i, "PERMISSION_DENIED"],
  [/^Request (?:had invalid|is missing required) authentication credential/i, "UNAUTHENTICATED"],
  [/^Request contains an invalid argument/i, "INVALID_ARGUMENT"],
  [/^Deadline expired before operation could complete/i, "DEADLINE_EXCEEDED"],
  [/^The service is currently unavailable/i, "UNAVAILABLE"],
  [/^The operation was aborted/i, "ABORTED"],
  [/^Internal error encountered/i, "INTERNAL"],
];
/** Google's sentence for an API that nobody enabled in the project, whose number it also names. */
const API_DISABLED_SENTENCE = /\bhas not been used in project \S+ before or it is disabled\b/;

/** Only the name of a status is ever taken out of Google's text. */
function rpcStatusInText(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const start = text.slice(0, 4_096).trim();
  return RPC_STATUS_IN_TEXT.exec(start)?.[0]
    ?? RPC_STATUS_BY_SENTENCE.find(([sentence]) => sentence.test(start))?.[1]
    ?? RPC_STATUS_AS_PROSE.exec(start.toUpperCase().replace(/[ -]/g, "_"))?.[0];
}

function rpcStatus(error: JsonRecord, httpStatus: number | undefined): string | undefined {
  if (typeof error.status === "string" && RPC_STATUS_NAMES.has(error.status)) return error.status;
  return (typeof error.code === "number" ? RPC_STATUS_BY_NUMBER[error.code] : undefined)
    ?? rpcStatusInText(error.message)
    ?? (httpStatus === undefined ? undefined : RPC_STATUS_BY_HTTP[httpStatus]);
}

/**
 * Map a refusal from Google: a REST error, the error of an operation, or an MCP error, whose `data`
 * may hold the same details. All of them follow `google.rpc.Status` with `ErrorInfo` and `Help`.
 */
export function colabErrorFromResponse(httpStatus: number | undefined, body: unknown): ColabApiError {
  const outer = isRecord(body) && isRecord(body.error) ? body.error : {};
  const inner = isRecord(outer.data) ? isRecord(outer.data.error) ? outer.data.error : outer.data : {};
  const rawDetails = [outer.details, inner.details].find(Array.isArray) ?? [];
  const details: JsonRecord[] = rawDetails.filter(isRecord);
  const status = rpcStatus(inner, undefined) ?? rpcStatus(outer, httpStatus);
  const info = details.find(detail => typeof detail.reason === "string");
  const reason = typeof info?.reason === "string" && /^[A-Z][A-Z0-9_]{0,62}$/.test(info.reason) ? info.reason
    : typeof outer.message !== "string" ? undefined
      : /\b(?:SERVICE_DISABLED|API_DISABLED)\b/.exec(outer.message)?.[0] ?? (API_DISABLED_SENTENCE.test(outer.message) ? "SERVICE_DISABLED" : undefined);
  const facts = { ...(httpStatus === undefined ? {} : { httpStatus }), ...(status ? { status } : {}), ...(reason ? { reason } : {}) };
  if (reason === "SERVICE_DISABLED" || reason === "API_DISABLED") {
    const metadata = isRecord(info?.metadata) ? info.metadata : {};
    const helpUrls = details.flatMap(detail => Array.isArray(detail.links) ? detail.links.filter(isRecord).map(link => link.url) : []);
    const enableUrl = [metadata.activationUrl, ...helpUrls].map(checkedEnableUrl).find(url => url !== undefined);
    return new ColabApiError("api_not_enabled", { ...facts, enableUrl: enableUrl ?? fallbackEnableUrl() });
  }
  if (httpStatus === 401 || status === "UNAUTHENTICATED" || reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT") return new ColabApiError("sign_in_again", facts);
  if (httpStatus === 429 || status === "RESOURCE_EXHAUSTED") return new ColabApiError("quota", facts);
  if (status === "PERMISSION_DENIED") return new ColabApiError("permission_denied", facts);
  if (status === "UNAVAILABLE" || status === "DEADLINE_EXCEEDED" || status === "INTERNAL" || (httpStatus ?? 0) >= 500) {
    return new ColabApiError("unavailable", facts);
  }
  return new ColabApiError("unexpected_response", facts);
}

interface ColabCall {
  method?: "GET" | "POST" | "DELETE";
  body?: JsonRecord;
  /** The account to ask as. For a runtime it is the one that started it. */
  account: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

async function colabCall(path: string, { method = "GET", body, account, signal, timeoutMs = REQUEST_TIMEOUT_MS }: ColabCall): Promise<JsonRecord> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await sendWithColabToken(accessToken => fetchFromGoogle(`${API_BASE}/${path}`, {
    method,
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: requestSignal,
  }), account);
  const answer = await readGoogleJson(response, requestSignal);
  if (!response.ok) throw colabErrorFromResponse(response.status, answer);
  // A deletion has nothing to say beyond its status.
  if (method === "DELETE") return {};
  if (!isRecord(answer)) throw new ColabApiError("unexpected_response", { httpStatus: response.status });
  return answer;
}

export type ColabPlan = "free" | "pro" | "pro_plus" | "unknown";

const PLANS: Readonly<Record<string, ColabPlan>> = {
  SUBSCRIPTION_TIER_FREE: "free",
  SUBSCRIPTION_TIER_PRO: "pro",
  SUBSCRIPTION_TIER_PRO_PLUS: "pro_plus",
};

export async function getColabPlan(account: string, signal?: AbortSignal): Promise<ColabPlan> {
  const { tier } = await colabCall("subscription", { account, signal });
  return typeof tier === "string" && Object.hasOwn(PLANS, tier) ? PLANS[tier]! : "unknown";
}

export interface ColabRuntimeSpec {
  variant: "CPU" | "GPU" | "TPU";
  /** Google's model name, for example "T4". Null for a CPU runtime. */
  accelerator: string | null;
  highMemory: boolean;
  eligible: boolean;
}

/** What identifies a runtime type. */
export type ColabHardware = Omit<ColabRuntimeSpec, "eligible">;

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
export async function listColabRuntimeSpecs(account: string, signal?: AbortSignal): Promise<ColabRuntimeSpec[]> {
  const { runtimeSpecs } = await colabCall("runtimespecs", { account, signal });
  return Array.isArray(runtimeSpecs) ? runtimeSpecs.flatMap(runtimeSpec) : [];
}

// --- Runtimes ----------------------------------------------------------------------------------

export interface ColabRuntimeRequest {
  /** Chosen by OpenCodex, so that it is known before Google answers. */
  id: string;
  /** Google creates one runtime per request ID, however often the request is repeated. */
  requestId: string;
  hardware: ColabHardware;
  account: string;
}

/** Null once the operation is done, otherwise its name. A failed one throws, except that the runtime exists. */
function unfinishedOperation(operation: JsonRecord): string | null {
  if (operation.done === true) {
    if (!isRecord(operation.error)) return null;
    const error = colabErrorFromResponse(undefined, { error: operation.error });
    if (error.status === "ALREADY_EXISTS") return null;
    throw error;
  }
  const { name } = operation;
  if (typeof name !== "string" || !/^operations\/[A-Za-z0-9._~-]{1,256}$/.test(name)) throw new ColabApiError("unexpected_response");
  return name;
}

/** Ask for a runtime. Null means it is ready, otherwise the answer names the operation to ask about. */
export async function requestColabRuntime({ id, requestId, hardware, account }: ColabRuntimeRequest, signal: AbortSignal): Promise<string | null> {
  const runtimeSpec = {
    variant: `VARIANT_${hardware.variant}`,
    accelerator: hardware.accelerator ?? "NONE",
    shape: hardware.highMemory ? "SHAPE_HIGHMEM" : "SHAPE_STANDARD",
  };
  try {
    return unfinishedOperation(await colabCall(`runtimes?${new URLSearchParams({ runtimeId: id, requestId })}`, {
      method: "POST", body: { runtimeSpec }, account, signal, timeoutMs: CREATE_TIMEOUT_MS,
    }));
  } catch (error) {
    if (error instanceof ColabApiError && error.status === "ALREADY_EXISTS") return null;
    throw error;
  }
}

export async function pollColabOperation(name: string, account: string, signal: AbortSignal): Promise<string | null> {
  return unfinishedOperation(await colabCall(name, { account, signal }));
}

/** "absent" means that Google knows no such runtime. */
export async function deleteColabRuntime(id: string, account: string, signal?: AbortSignal): Promise<"deleted" | "absent"> {
  try {
    await colabCall(`runtimes/${id}`, { method: "DELETE", account, signal });
    return "deleted";
  } catch (error) {
    if (error instanceof ColabApiError && error.status === "NOT_FOUND") return "absent";
    throw error;
  }
}

export async function colabRuntimeExists(id: string, account: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await colabCall(`runtimes/${id}`, { account, signal });
    return true;
  } catch (error) {
    if (error instanceof ColabApiError && error.status === "NOT_FOUND") return false;
    throw error;
  }
}

/** One entry per runtime of the account, whoever started it: its ID, or null for a name of another form. */
export async function listColabRuntimeIds(account: string, signal?: AbortSignal): Promise<(string | null)[]> {
  const { runtimes } = await colabCall("runtimes", { account, signal });
  return Array.isArray(runtimes)
    ? runtimes.map(runtime => isRecord(runtime) && typeof runtime.name === "string" ? /^runtimes\/([a-z0-9-]{1,63})$/.exec(runtime.name)?.[1] ?? null : null)
    : [];
}

/** How to reach the files of a runtime. The token is for the request to that address and for nothing else. */
export interface ColabConnection {
  url: URL;
  token: string;
  expiresAt: number;
}

export async function getColabConnection(id: string, account: string, signal?: AbortSignal): Promise<ColabConnection> {
  const { connectionInfo } = await colabCall(`runtimes/${id}`, { account, signal });
  const { url, token, expireTime } = isRecord(connectionInfo) ? connectionInfo : {};
  const address = typeof url === "string" && URL.canParse(url) ? new URL(url) : undefined;
  if (address?.protocol !== "https:" || address.username || address.password || typeof token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(token)) {
    throw new ColabApiError("unexpected_response");
  }
  const expiresAt = typeof expireTime === "string" ? Date.parse(expireTime) : NaN;
  return { url: address, token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0 };
}
