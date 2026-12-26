import type { TFn } from "../i18n/shared";
import { readJsonIfOk } from "../fetch-json";
import { isLocalTargetCheckFailure } from "../api";

function remainingCreditsToast(
  t: TFn,
  remaining: number | undefined,
): string {
  if (remaining === undefined) return t("codexAuth.resetSuccessGeneric");
  return t("codexAuth.resetSuccess", { remaining: String(remaining) });
}

/** One confirmed choice of a specific credit; the operation id is kept for a retry of it. */
export type ResetCreditRequest = { creditId: string; operationId: string };

/**
 * What a chosen-credit spend settled. `settled`: a definite answer, so the attempt is over.
 * `unknown`: it may have spent the credit, so only a same-id retry may follow. `rejected`:
 * refused before dispatch, so nothing was spent and the same id may be retried.
 */
export type ResetCreditAttempt = "settled" | "unknown" | "rejected";

export type ResetCreditResult = { ok: boolean; toast?: string; close?: boolean; attempt?: ResetCreditAttempt; accountChanged?: true };
export type ResetCreditFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function isResetCreditAccountReceipt(value: unknown): value is string {
  return typeof value === "string" && /^uai1_[0-9a-f]{64}$/.test(value);
}

const DEFINITE_CODES = new Set(["reset", "already_redeemed", "nothing_to_reset", "no_credit"]);
/** Ledger refusals answered before anything reaches OpenAI. */
const PRE_DISPATCH_CODES = new Set(["capacity", "unavailable", "server_busy"]);
/** 409s that bind this operation id elsewhere: retrying it can never spend here. */
const CONFLICT_CODES = new Set(["identity_mismatch", "target_mismatch", "target_conflict"]);

/**
 * The route's own request validation, answered before anything reaches OpenAI. Any other 400
 * (the proxy forwards an upstream 400 as "Upstream error 400") may follow a dispatch.
 */
const LOCAL_VALIDATION_ERRORS = new Set([
  "accountId required",
  "creditId required",
  "Invalid creditId format",
  "Invalid operationId format",
  "Invalid account id format",
  "Invalid accountReceipt",
]);

async function readAnyJson(resp: Response): Promise<{ code?: unknown; remaining?: unknown; error?: unknown } | null> {
  try {
    const value: unknown = await resp.json();
    return value && typeof value === "object" ? value as { code?: unknown; remaining?: unknown; error?: unknown } : null;
  } catch {
    return null;
  }
}

function accountChanged(t: TFn): ResetCreditResult {
  return { ok: false, close: true, attempt: "rejected", accountChanged: true, toast: t("codexAuth.resetCreditAccountUnverified") };
}

/** The consume gate answers this before it reads the body, so nothing was sent to OpenAI. */
function isSessionRequired(resp: Response, body: { error?: unknown } | null): boolean {
  const error = body?.error;
  return resp.status === 403 && typeof error === "object" && error !== null
    && (error as { code?: unknown }).code === "session_required";
}

function sessionRequired(t: TFn): ResetCreditResult {
  return { ok: false, attempt: "rejected", toast: t("resetSession.required") };
}

/**
 * Both choices use the confirmed route. Older proxies would ignore a receipt on their
 * consume routes, so neither choice can fall back to one of those routes.
 */
export async function redeemResetCredit(
  apiBase: string,
  accountId: string,
  t: TFn,
  load: (refresh?: boolean) => Promise<boolean>,
  request?: ResetCreditRequest,
  requestFetch: ResetCreditFetch = globalThis.fetch,
  accountReceipt?: string,
): Promise<ResetCreditResult> {
  if (!isResetCreditAccountReceipt(accountReceipt)) return { ok: false, attempt: "rejected", toast: t("codexAuth.resetError") };
  if (request) return redeemSelectedResetCredit(apiBase, accountId, t, load, request, requestFetch, accountReceipt);
  try {
    const resp = await requestFetch(`${apiBase}/api/codex-auth/reset-credits/consume-confirmed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId, accountReceipt }),
    });
    if (resp.status === 409 && (await readAnyJson(resp))?.code === "account_changed") return accountChanged(t);
    if (resp.status === 403 && isSessionRequired(resp, await readAnyJson(resp))) return sessionRequired(t);
    const result = await readJsonIfOk<{ code: string; remaining?: number }>(resp);
    if (!result) return { ok: false, toast: t("codexAuth.resetError") };
    return settledResult(result, t, load);
  } catch {
    return { ok: false, toast: t("codexAuth.resetError") };
  }
}

async function settledResult(
  result: { code: string; remaining?: number },
  t: TFn,
  load: (refresh?: boolean) => Promise<boolean>,
): Promise<ResetCreditResult> {
  if (result.code === "reset" || result.code === "already_redeemed") {
    await load(true);
    // Authoritative remaining comes from the management endpoint (refreshed quota).
    // Never invent a decrement from a stale modal snapshot.
    const remaining =
      typeof result.remaining === "number" && Number.isFinite(result.remaining)
        ? Math.max(0, result.remaining)
        : undefined;
    return {
      ok: true,
      close: true,
      toast: remainingCreditsToast(t, remaining),
    };
  }
  const key = result.code === "nothing_to_reset" ? "codexAuth.resetNothingToReset"
    : result.code === "no_credit" ? "codexAuth.resetNoCredit"
    : "codexAuth.resetError";
  return { ok: false, close: true, toast: t(key) };
}

async function redeemSelectedResetCredit(
  apiBase: string,
  accountId: string,
  t: TFn,
  load: (refresh?: boolean) => Promise<boolean>,
  request: ResetCreditRequest,
  requestFetch: ResetCreditFetch,
  accountReceipt: string,
): Promise<ResetCreditResult> {
  let resp: Response;
  try {
    resp = await requestFetch(`${apiBase}/api/codex-auth/reset-credits/consume-confirmed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId, accountReceipt, creditId: request.creditId, operationId: request.operationId }),
    });
  } catch {
    return { ok: false, attempt: "unknown" };
  }
  const body = await readAnyJson(resp);
  const code = typeof body?.code === "string" ? body.code : undefined;
  if (resp.ok && code && DEFINITE_CODES.has(code)) {
    const remaining = typeof body?.remaining === "number" ? body.remaining : undefined;
    return { ...await settledResult({ code, remaining }, t, load), attempt: "settled" };
  }
  if (resp.status === 409 && code && CONFLICT_CODES.has(code)) {
    return { ok: false, attempt: "settled", toast: t("codexAuth.resetCreditConflict") };
  }
  if (resp.status === 409 && code === "account_changed") return accountChanged(t);
  if (isSessionRequired(resp, body)) return sessionRequired(t);
  const targetRefused = (resp.status === 409 && body?.error === "target_changed")
    || isLocalTargetCheckFailure(resp);
  const localValidation = resp.status === 400 && typeof body?.error === "string" && LOCAL_VALIDATION_ERRORS.has(body.error);
  if (targetRefused || localValidation || (resp.status === 503 && code && PRE_DISPATCH_CODES.has(code))) {
    return { ok: false, attempt: "rejected", toast: t("codexAuth.resetError") };
  }
  // A 404/405 may be an older proxy without the route or an upstream answer passed through;
  // neither proves the credit was or was not spent.
  return {
    ok: false,
    attempt: "unknown",
    ...(resp.status === 404 || resp.status === 405
      ? { toast: t("codexAuth.resetSelectedUnsupported", { status: String(resp.status) }) }
      : {}),
  };
}
