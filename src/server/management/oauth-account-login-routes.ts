import { randomUUID } from "node:crypto";
import { isLoginOnlyProviderId } from "../../providers/login-only";
import { codexAccountNamespaceProviderCollisionError } from "../../codex/account-namespace-match";
import { readConfigDiagnostics, reconcileLiveConfigFromDisk } from "../../config";
import { emailMaskingEnabled } from "../../lib/privacy";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import {
  getLoginStatus,
  isCodeLoginFlow,
  isPublicOAuthProvider,
  loginFlowAccountId,
  publicOAuthAuthenticationErrorMessage,
  startLoginFlow,
  submitLoginCode,
  submitManualLoginCode,
  supportsCodeLoginMode,
  supportsDeviceLoginMode,
  waitForLoginSettled,
} from "../../oauth";
import {
  antigravityRiskRefusalBody,
  hasAntigravityRiskAcknowledgement,
  requiresAntigravityRiskAcknowledgement,
} from "../../oauth/antigravity-risk";
import { isOAuthCredentialSiblingOf } from "../../oauth/credential-siblings";
import {
  cancelKiroDeviceLogin,
  kiroDeviceConfigBaseline,
  selectKiroDeviceProfile,
  startKiroDeviceLogin,
} from "../../oauth/kiro-device-login";
import { parseKiroIamOptions } from "../../oauth/kiro-iam-identity-center";
import { OAuthMutationBusyError } from "../../oauth/store";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonFields } from "./body";
import type { ManagementContext } from "./context";
import { metaMuseConsentRequired } from "./oauth-account-routes-support";

interface LoginBody {
  provider?: string;
  row?: unknown;
  addAccount?: boolean;
  accountId?: string;
  reauth?: boolean;
  openBrowser?: unknown;
  method?: unknown;
  mode?: unknown;
  device?: unknown;
  startUrl?: unknown;
  region?: unknown;
  flowId?: unknown;
  profileArn?: unknown;
}

function validateLoginMode(provider: string, body: LoginBody) {
  // Omitted mode is the localhost-callback flow this route has always run.
  if (body.mode !== undefined && body.mode !== "callback" && body.mode !== "code") {
    return jsonResponse({ error: "mode must be \"callback\" or \"code\"" }, 400);
  }
  const codeMode = body.mode === "code";
  if (codeMode && !supportsCodeLoginMode(provider)) {
    return jsonResponse({ error: "code_mode_unsupported" }, 400);
  }
  // `device: true` picks the provider's device grant over its browser callback (xAI).
  if (body.device !== undefined && body.device !== true) return jsonResponse({ error: "device must be true" }, 400);
  const device = body.device === true;
  if (device && (codeMode || !supportsDeviceLoginMode(provider))) {
    return jsonResponse({ error: "device_login_unsupported" }, 400);
  }
  return { codeMode, device };
}

async function handleKiroDeviceLogin(
  { config, principal }: ManagementContext,
  body: LoginBody,
  reauth: boolean,
): Promise<Response> {
  if (body.flowId !== undefined) {
    if (reauth || body.method !== undefined || typeof body.flowId !== "string" || body.flowId.length > 128
      || typeof body.profileArn !== "string" || body.profileArn.length > 256) return jsonResponse({ error: "invalid Kiro profile selection" }, 400);
    const owner = principal ?? "admin-token";
    const baseline = kiroDeviceConfigBaseline(body.flowId, owner);
    const status = await selectKiroDeviceProfile(body.flowId, owner, body.profileArn);
    if (!status) return jsonResponse({ error: "unknown Kiro profile selection" }, 404);
    if (status.state === "done") {
      reconcileLiveConfigFromDisk(config, baseline ?? structuredClone(config));
      reconcileLiveStateStores();
    }
    return jsonResponse(status);
  }
  if (body.method !== "builder-id" && body.method !== "google" && body.method !== "github" && body.method !== "iam-identity-center") {
    return jsonResponse({ error: "invalid Kiro device method" }, 400);
  }
  if (reauth) return jsonResponse({ error: "native_login_is_add_only" }, 400);
  const iam = body.method === "iam-identity-center" ? parseKiroIamOptions(body) : undefined;
  if (body.method === "iam-identity-center" && !iam) return jsonResponse({ error: "invalid Kiro IAM portal or region" }, 400);
  try {
    return jsonResponse(await startKiroDeviceLogin(body.method, principal ?? "admin-token", readConfigDiagnostics().config, iam));
  } catch {
    return jsonResponse({ error: "Kiro device login could not start" }, 409);
  }
}

async function startLogin(ctx: ManagementContext): Promise<Response> {
  const { req, config } = ctx;
  const body = await readManagementJsonFields(req) as LoginBody;
  const provider = (body.provider ?? "").trim().toLowerCase();
  if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
  // `row`: the sibling provider row this login publishes (Kimi (Responses) through the Kimi login).
  if (body.row !== undefined && (typeof body.row !== "string" || !isOAuthCredentialSiblingOf(body.row, provider))) {
    return jsonResponse({ error: "row must be a provider that shares this login" }, 400);
  }
  // Antigravity sign-in can get the Google account disabled. Every client asks first; this is
  // the check none of them can skip, and it runs before any flow state is created.
  if (requiresAntigravityRiskAcknowledgement(provider) && !hasAntigravityRiskAcknowledgement(body)) {
    return jsonResponse(antigravityRiskRefusalBody(), 403);
  }
  if (provider === "m365-copilot") {
    const { shouldOpenBrowserForLogin } = await import("../../oauth/open-browser-choice");
    if (!shouldOpenBrowserForLogin(body.openBrowser, config)) {
      return jsonResponse({ error: "Microsoft 365 Copilot sign-in requires an isolated window in a supported local browser." }, 400);
    }
  }
  const mode = validateLoginMode(provider, body);
  if (mode instanceof Response) return mode;
  // Muse may import a local Keychain credential or start a device grant; add-account
  // and reauth skip the import. All management login paths require the dashboard
  // principal before credential acquisition. A raw token proves administration,
  // not acknowledgement; caller-supplied headers are not consent evidence.
  const consentRequired = metaMuseConsentRequired(provider, ctx);
  if (consentRequired) return consentRequired;
  const namespaceCollision = codexAccountNamespaceProviderCollisionError(config.codexAccountNamespaces, provider);
  if (namespaceCollision) return jsonResponse({ error: namespaceCollision }, 409);
  const accountId = body.accountId?.trim();
  const reauth = body.reauth === true || Boolean(accountId);
  if (provider === "kiro") {
    if (reauth && !accountId) return jsonResponse({ error: "Kiro reauth requires an accountId" }, 400);
    if (body.flowId !== undefined || body.method !== undefined) return handleKiroDeviceLogin(ctx, body, reauth);
  }
  return beginOAuthFlow(config, body, { provider, accountId, reauth, ...mode });
}

interface LoginOptions {
  provider: string;
  accountId?: string;
  reauth: boolean;
  codeMode: boolean;
  device: boolean;
}

async function beginOAuthFlow(
  config: ManagementContext["config"],
  body: LoginBody,
  { provider, accountId, reauth, codeMode, device }: LoginOptions,
): Promise<Response> {
  try {
    if (accountId) {
      const { getAccountSet } = await import("../../oauth/store");
      const set = getAccountSet(provider);
      if (!set?.accounts.some(a => a.id === accountId)) {
        return jsonResponse({ error: "Unknown account for reauth" }, 404);
      }
    }
    // Use persisted state, not the live object, as the merge base: another management
    // request may already have mutated live config and yielded before its save.
    const persistedBaseline = readConfigDiagnostics().config;
    // addAccount / reauth forces a fresh browser identity (skips local-CLI token import).
    // The xAI device caller also needs its own flow identity for polling.
    const flowId = codeMode || isLoginOnlyProviderId(provider) || provider === "m365-copilot" || provider === "grok-legacy-oauth" || (provider === "xai" && device) ? randomUUID() : undefined;
    const login = await startLoginFlow(provider, {
      forceLogin: body.addAccount === true || reauth,
      ...(accountId ? { reauthAccountId: accountId } : {}),
      ...(codeMode ? { codeMode: true } : {}),
      ...(device ? { flow: "device" as const } : {}),
      ...(typeof body.row === "string" ? { publishRow: body.row } : {}),
    }, {
      ...(flowId ? { flowId } : {}),
      // startLoginFlow returns the authorization URL before background persistence completes.
      // Three-way reconcile settled disk changes so a failed login cannot leave a provider
      // live-only and an in-flight management mutation cannot be erased before it saves.
      onSettled: () => {
        reconcileLiveConfigFromDisk(config, persistedBaseline);
        reconcileLiveStateStores();
      },
    });
    return await loginResponse(config, body.openBrowser, login, codeMode, flowId);
  } catch (err) {
    if (err instanceof OAuthMutationBusyError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const duplicateLoginMessage = `A login for ${provider} is already in progress`;
    return jsonResponse({
      error: message === duplicateLoginMessage
        ? duplicateLoginMessage
        : publicOAuthAuthenticationErrorMessage(err),
    }, 409);
  }
}

async function loginResponse(
  config: ManagementContext["config"],
  openBrowser: unknown,
  { url: authUrl, instructions, deviceCode, expiresAt }: Awaited<ReturnType<typeof startLoginFlow>>,
  codeMode: boolean,
  flowId: string | undefined,
): Promise<Response> {
  // Open the browser server-side (the proxy runs on the user's machine) — the GUI's window.open
  // is popup-blocked because it runs after an await, not a direct click.
  const { shouldOpenBrowserForLogin } = await import("../../oauth/open-browser-choice");
  let browserLaunch: "started" | "failed" | "skipped" = "skipped";
  if (authUrl && !deviceCode && shouldOpenBrowserForLogin(openBrowser, config)) {
    const { openUrl } = await import("../../lib/open-url");
    browserLaunch = (await openUrl(authUrl)).status === "started" ? "started" : "failed";
  }
  return jsonResponse({
    url: authUrl,
    instructions,
    deviceCode,
    browserLaunch,
    ...(codeMode ? { mode: "code", flowId, expiresAt } : flowId ? { flowId } : {}),
  });
}

async function cancelLogin({ req, principal }: ManagementContext): Promise<Response> {
  const body = await readManagementJsonFields(req) as { provider?: string; flowId?: unknown };
  const provider = (body.provider ?? "").trim().toLowerCase();
  if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
  if (provider === "kiro" && body.flowId !== undefined) {
    if (typeof body.flowId !== "string") return jsonResponse({ error: "unknown login flow" }, 404);
    const result = cancelKiroDeviceLogin(body.flowId, principal ?? "admin-token");
    return result ? jsonResponse(result) : jsonResponse({ error: "unknown login flow" }, 404);
  }
  if ((provider === "m365-copilot" || ((provider === "xai" || provider === "grok-legacy-oauth") && body.flowId !== undefined))
    && (typeof body.flowId !== "string" || !body.flowId.trim() || body.flowId.length > 128)) return jsonResponse({ error: "unknown login flow" }, 404);
  const { cancelLoginFlow } = await import("../../oauth");
  // Without a flow id this cancels the provider's newest in-flight login, which is what the
  // single-user GUI has always meant by "Cancel". A host running concurrent code logins for
  // several users passes the flowId it was given at /api/oauth/login.
  const cancelled = cancelLoginFlow(provider, typeof body.flowId === "string" ? body.flowId : undefined,
    { dismissSettledFailure: true });
  return jsonResponse({ ok: true, cancelled });
}

async function submitCode(ctx: ManagementContext): Promise<Response> {
  const { req, config } = ctx;
  const body = await readManagementJsonFields(req) as { provider?: string; input?: string; code?: string; flowId?: unknown };
  const provider = (body.provider ?? "").trim().toLowerCase();
  if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
  const consentRequired = metaMuseConsentRequired(provider, ctx);
  if (consentRequired) return consentRequired;
  if (provider === "m365-copilot") return jsonResponse({ ok: false, error: "no_pending_login" }, 409);
  const flowId = typeof body.flowId === "string" ? body.flowId : undefined;
  const maskEmails = emailMaskingEnabled(config);
  // Only a code flow of THIS provider gets the outcome-waiting contract; that flow is single-use,
  // so at most one request ever waits on it. A flow id naming anything else (a callback flow,
  // another provider's flow, nothing) has no code login to complete.
  const codeFlow = isCodeLoginFlow(provider, flowId);
  if (flowId !== undefined && !codeFlow) return jsonResponse({ ok: false, error: "no_pending_login" }, 409);
  const input = typeof body.input === "string" ? body.input : typeof body.code === "string" ? body.code : "";
  // Authorization responses are measured in hundreds of bytes; never accept the
  // generic management-body allowance here.
  if (input.length > 4096) {
    return codeFlow
      ? jsonResponse({ ok: false, error: "malformed_input" }, 400)
      : jsonResponse({ error: "input too long" }, 400);
  }
  if (!codeFlow) {
    const result = submitManualLoginCode(provider, input);
    if (!result.ok) return jsonResponse({ error: result.error }, 409);
    return jsonResponse({ ok: true });
  }
  const submitted = submitLoginCode(provider, input, flowId);
  // Rejected before any token request: the flow stays alive so the user can paste again.
  if (!submitted.ok) {
    return jsonResponse({ ok: false, error: submitted.code }, submitted.code === "no_pending_login" ? 409 : 400);
  }
  // The exchange itself times out at 30s inside the provider client; this only has to
  // outlast it so a hung socket surfaces as an answer rather than as a hung request.
  // Pinned to the flow this paste actually landed in: with several code logins in flight for
  // one provider, "the newest flow" by the time this resolves may be somebody else's.
  const settled = await waitForLoginSettled(provider, 60_000, submitted.flowId);
  const status = getLoginStatus(provider, maskEmails, submitted.flowId);
  if (!settled) return jsonResponse({ ok: false, error: "provider_unreachable" }, 400);
  if (status.error) {
    const failure = status.errorCode ?? "invalid_or_expired_code";
    return jsonResponse({ ok: false, error: failure }, failure === "no_pending_login" ? 409 : 400);
  }
  // A flow dropped while waiting (logout, clear) never completed, whatever the store now holds.
  if (status.status !== "complete") return jsonResponse({ ok: false, error: "no_pending_login" }, 409);
  // The account THIS flow wrote, which need not be the active one (reauth of an inactive account,
  // or a concurrent login that finished later).
  const savedId = loginFlowAccountId(provider, submitted.flowId);
  const account = savedId === undefined ? undefined : status.accounts?.find(entry => entry.id === savedId);
  return jsonResponse({ ok: true, ...(account ? { account: { id: account.id, email: account.email } } : {}) });
}

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.req.method !== "POST") return null;
  if (ctx.url.pathname === "/api/oauth/login") return startLogin(ctx);
  if (ctx.url.pathname === "/api/oauth/login/cancel") return cancelLogin(ctx);
  if (ctx.url.pathname === "/api/oauth/login/code") return submitCode(ctx);
  return null;
}
