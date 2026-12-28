/**
 * Management API routes for `xAI Grok (Legacy OAuth)` (`grok-legacy-oauth`).
 *
 * - `GET  /api/grok-legacy-oauth/login` — inspect active RFC 8628 device flow status & accounts.
 * - `POST /api/grok-legacy-oauth/login` — start (`action !== "cancel"`) or cancel (`action: "cancel"`)
 *   an RFC 8628 Device Authorization Grant against `https://auth.x.ai` in the isolated
 *   `grok-legacy-oauth` auth-store slot (never touching `xai`, `grok-acp`, or `cursor`).
 * - `GET  /api/grok-legacy-oauth/quota` — 0-turn `cli-chat-proxy.grok.com/v1/billing?format=credits`
 *   quota probe with terminal Legacy Privacy Mode 403 (`[WKE=privacy-mode:legacy]`) detection.
 */
import { assertPersistedConfigNotNewer } from "../../config/persisted-mutation";
import { randomUUID } from "node:crypto";
import { codexAccountNamespaceProviderCollisionError } from "../../codex/account-namespace-match";
import { readConfigDiagnostics, reconcileLiveConfigFromDisk } from "../../config";
import { emailMaskingEnabled, projectEmail } from "../../lib/privacy";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import {
  cancelLoginFlow,
  getLoginStatus,
  getValidAccessSnapshotForAccount,
  getValidAccessTokenSnapshot,
  OAuthAccountPausedError,
  OAuthLoginRequiredError,
  publicOAuthAuthenticationErrorMessage,
  startLoginFlow,
} from "../../oauth";
import { getAccountSet, listAccounts, OAuthMutationBusyError } from "../../oauth/store";
import {
  GROK_LEGACY_OAUTH_PROVIDER_ID,
  probeGrokLegacyCreditsQuota,
  type GrokLegacyQuotaProbeResult,
} from "../../providers/grok-legacy-oauth";
import { jsonResponse } from "../auth-cors";
import { isJsonObject, readOptionalManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";

export interface GrokLegacyOAuthRouteDeps {
  probeQuota?: typeof probeGrokLegacyCreditsQuota;
  getAccessSnapshot?: (accountId?: string) => Promise<{ accessToken: string; accountId: string; providerUserId?: string } | null>;
}

function projectStoredAccounts(ctx: ManagementContext) {
  const maskEmails = emailMaskingEnabled(ctx.config);
  const set = getAccountSet(GROK_LEGACY_OAUTH_PROVIDER_ID);
  return listAccounts(GROK_LEGACY_OAUTH_PROVIDER_ID).map(account => ({
    id: account.id,
    email: account.credential.email ? projectEmail(account.credential.email, maskEmails) : null,
    active: set?.activeAccountId === account.id,
    needsReauth: account.needsReauth === true,
    paused: account.paused === true,
  }));
}

export async function handleGrokLegacyOAuthLogin(ctx: ManagementContext): Promise<Response> {
  if (ctx.req.method === "GET") {
    const flowId = ctx.url.searchParams.get("flowId")?.trim() || undefined;
    const status = getLoginStatus(GROK_LEGACY_OAUTH_PROVIDER_ID, emailMaskingEnabled(ctx.config), flowId);
    return jsonResponse({
      provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
      ...status,
      accounts: projectStoredAccounts(ctx),
    });
  }
  if (ctx.req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  let body: unknown;
  try {
    body = await readOptionalManagementJsonBody(ctx.req);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  if (!isJsonObject(body)) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  const rec = body;

  if (rec.action === "cancel") {
    if (rec.flowId !== undefined && (typeof rec.flowId !== "string" || !rec.flowId.trim() || rec.flowId.length > 128)) {
      return jsonResponse({ error: "unknown login flow" }, 404);
    }
    const flowId = typeof rec.flowId === "string" ? rec.flowId.trim() : undefined;
    const cancelled = cancelLoginFlow(GROK_LEGACY_OAUTH_PROVIDER_ID, flowId, { dismissSettledFailure: true });
    return jsonResponse({ ok: true, provider: GROK_LEGACY_OAUTH_PROVIDER_ID, cancelled });
  }
  // The sign-in saves a provider row. Cancelling one does not.
  assertPersistedConfigNotNewer();

  const namespaceCollision = codexAccountNamespaceProviderCollisionError(
    ctx.config.codexAccountNamespaces,
    GROK_LEGACY_OAUTH_PROVIDER_ID,
  );
  if (namespaceCollision) return jsonResponse({ error: namespaceCollision }, 409);

  const flowId = randomUUID();
  const reauthAccountId = typeof rec.accountId === "string" && rec.accountId.trim() ? rec.accountId.trim() : undefined;
  if (reauthAccountId) {
    const set = getAccountSet(GROK_LEGACY_OAUTH_PROVIDER_ID);
    if (!set?.accounts.some(a => a.id === reauthAccountId)) {
      return jsonResponse({ error: "Unknown account for reauth" }, 404);
    }
  }

  const persistedBaseline = readConfigDiagnostics().config;

  try {
    const { url: verificationUri, instructions, deviceCode, expiresAt } = await startLoginFlow(
      GROK_LEGACY_OAUTH_PROVIDER_ID,
      {
        forceLogin: rec.addAccount === true || Boolean(reauthAccountId),
        ...(reauthAccountId ? { reauthAccountId } : {}),
        flow: "device",
      },
      {
        flowId,
        // Reconcile settled disk mutations back into the live config and state stores so a
        // completed login is immediately routable and never clobbered by a later live save.
        onSettled: () => {
          reconcileLiveConfigFromDisk(ctx.config, persistedBaseline);
          reconcileLiveStateStores();
        },
      },
    );
    return jsonResponse({
      provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
      flowId,
      verificationUri,
      userCode: deviceCode ?? null,
      instructions: instructions ?? null,
      expiresAt: expiresAt ?? null,
    });
  } catch (err) {
    if (err instanceof OAuthMutationBusyError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const duplicate = `A login for ${GROK_LEGACY_OAUTH_PROVIDER_ID} is already in progress`;
    return jsonResponse({
      error: message === duplicate ? duplicate : publicOAuthAuthenticationErrorMessage(err),
    }, 409);
  }
}

export async function handleGrokLegacyOAuthQuota(
  ctx: ManagementContext,
  deps: GrokLegacyOAuthRouteDeps = {},
): Promise<Response> {
  if (ctx.req.method !== "GET") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }
  const requestedAccountId = ctx.url.searchParams.get("accountId")?.trim() || undefined;
  const allowMonthlyFallback = ctx.url.searchParams.get("allowMonthlyFallback") !== "false";

  let snapshot: { accessToken: string; accountId: string; providerUserId?: string } | null = null;
  try {
    if (deps.getAccessSnapshot) {
      snapshot = await deps.getAccessSnapshot(requestedAccountId);
    } else if (requestedAccountId) {
      const resolved = await getValidAccessSnapshotForAccount(GROK_LEGACY_OAUTH_PROVIDER_ID, requestedAccountId);
      snapshot = { accessToken: resolved.accessToken, accountId: resolved.accountId, providerUserId: resolved.providerUserId };
    } else {
      const resolved = await getValidAccessTokenSnapshot(GROK_LEGACY_OAUTH_PROVIDER_ID);
      snapshot = { accessToken: resolved.accessToken, accountId: resolved.accountId, providerUserId: resolved.providerUserId };
    }
  } catch (error) {
    if (error instanceof OAuthLoginRequiredError) {
      snapshot = null;
    } else {
      return jsonResponse({
        provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
        // The saved login may still be good, so this must not ask for a new one.
        status: "error",
        failureCode: "account_unavailable",
        detail: error instanceof OAuthAccountPausedError
          ? "This xAI Grok (Legacy OAuth) account is paused. Resume it in account settings."
          : "The xAI Grok (Legacy OAuth) session could not be refreshed right now. Try again shortly.",
        checkedAtMs: Date.now(),
      } satisfies GrokLegacyQuotaProbeResult);
    }
  }

  if (!snapshot) {
    return jsonResponse({
      provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
      status: "needs_login",
      failureCode: "account_unavailable",
      detail: "No xAI Grok (Legacy OAuth) account is signed in.",
      checkedAtMs: Date.now(),
    } satisfies GrokLegacyQuotaProbeResult);
  }

  const probe = deps.probeQuota ?? probeGrokLegacyCreditsQuota;
  const result = await probe(
    {
      accessToken: snapshot.accessToken,
      upstreamAccountId: snapshot.providerUserId ?? snapshot.accountId,
      allowMonthlyFallback,
    },
    { signal: ctx.req.signal },
  );

  const account = listAccounts(GROK_LEGACY_OAUTH_PROVIDER_ID).find(a => a.id === snapshot.accountId);
  const maskEmails = emailMaskingEnabled(ctx.config);
  return jsonResponse({
    ...result,
    accountId: snapshot.accountId,
    email: account?.credential.email ? projectEmail(account.credential.email, maskEmails) : null,
  });
}

export async function handleGrokLegacyOAuthRoutes(
  ctx: ManagementContext,
  deps: GrokLegacyOAuthRouteDeps = {},
): Promise<Response | null> {
  if (ctx.url.pathname === "/api/grok-legacy-oauth/login" && (ctx.req.method === "GET" || ctx.req.method === "POST")) {
    return handleGrokLegacyOAuthLogin(ctx);
  }
  if (ctx.url.pathname === "/api/grok-legacy-oauth/quota" && ctx.req.method === "GET") {
    return handleGrokLegacyOAuthQuota(ctx, deps);
  }
  return null;
}
