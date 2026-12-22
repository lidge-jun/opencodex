import type { AdapterRequest, ProviderAdapter } from "../../adapters/base";
import { buildResponsesTransport } from "../../adapters/openai-responses/transport";
import { CodexDaybreakSelectionError, DAYBREAK_BLUE_ALIAS, daybreakBluePrograms } from "../../codex/daybreak-model-choice";
import { createCodexAuthDispatchGuard, type CodexAuthContext, type ResolveCodexAuthContextOptions } from "../../codex/auth-context";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import { daybreakGrantStillCurrent, resolveCredentialDaybreakModel } from "../../codex/model-entitlements";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers-destination";
import { slugsEquivalent } from "../../providers/slug-codec";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { RouteResult } from "../../router";
import { threadRequestsDaybreak } from "../../codex/thread-daybreak";
import { beginDaybreakRequest } from "../../usage/daybreak-program";
import { hasForwardableCodexBearer } from "../auth-cors";
import { isThreadSpawnRequest } from "../effort-policy";
import type { RequestLogContext } from "../request-log";
import type { PhysicalHeaderGuard } from "./fetch-helpers";

// A receipt belongs to one serialized adapter request. No credential material is logged or persisted.
const daybreakReceipts = new WeakMap<AdapterRequest, (actual: Headers, current: CodexAuthContext) => boolean>();

export function codexRequestDispatchGuard(request: AdapterRequest, ...args: Parameters<typeof createCodexAuthDispatchGuard>): PhysicalHeaderGuard | undefined {
  const regular = createCodexAuthDispatchGuard(...args);
  if (!isCodexDaybreakAlias(args[2]) && !daybreakReceipts.has(request) && !request.outboundDaybreakBlue) return regular;
  const finalCredentials = (actual: Headers): void => {
    if (!daybreakReceipts.get(request)?.(actual, args[0])) {
      throw new CodexDaybreakSelectionError("The current Codex credential and model no longer confirm this prepared Daybreak Blue request.");
    }
  };
  return Object.assign((actual: Headers) => { regular?.(actual); finalCredentials(actual); }, { finalCredentials });
}

export function isCodexDaybreakAlias(model: string): boolean {
  return slugsEquivalent(model, DAYBREAK_BLUE_ALIAS);
}

export function requestsNativeDaybreak(provider: OcxProviderConfig, body: unknown): boolean {
  if (!isCanonicalOpenAiForwardProvider(provider) || !body || typeof body !== "object" || !("access_programs" in body)) return false;
  const programs = body.access_programs;
  return !!programs && typeof programs === "object" && "cyber" in programs && programs.cyber === "daybreak_blue";
}

export function blueAccountSelection(model: string | undefined, native: boolean, log: RequestLogContext):
  NonNullable<ResolveCodexAuthContextOptions["daybreakSelection"]> {
  return { model, native, onNoGrant: () => { log.daybreakProgramReason = "no_eligible_account"; } };
}

/** Native goal continuations may omit the per-turn selector. Never infer a credential or a route. */
export function prepareDaybreakSelection(
  req: Request, route: RouteResult, config: OcxConfig, log: RequestLogContext, body: unknown, localSelector: unknown,
): { aliasBlue: boolean; nativeBlue: boolean; restored?: Record<string, unknown> } {
  if (!isCanonicalOpenAiForwardProvider(route.provider)) return { aliasBlue: false, nativeBlue: false };
  const aliasBlue = isCodexDaybreakAlias(route.modelId);
  if (!aliasBlue && typeof localSelector === "string" && route.providerName === "openai" && route.routeKind === "native"
    && !route.credentialDomainRewrite && !route.combo && !route.codexAccountNamespace && !route.codexAccountId
    && body && typeof body === "object" && "model" in body && body.model === route.modelId) {
    const programs = "access_programs" in body ? body.access_programs : undefined;
    const omitted = programs === undefined || (programs !== null && typeof programs === "object"
      && !Array.isArray(programs) && !("cyber" in programs));
    if (omitted && hasForwardableCodexBearer(req.headers, config)
      && (!isThreadSpawnRequest(req.headers) || req.headers.has("x-codex-parent-thread-id"))
      && threadRequestsDaybreak(req.headers, route.modelId, localSelector)) {
      // The same raw body can feed a compact handoff or another route. Only project onto this send.
      const restored = daybreakBluePrograms(programs);
      beginDaybreakRequest(log, { access_programs: restored }, false);
      return { aliasBlue: false, nativeBlue: true, restored };
    }
  }
  beginDaybreakRequest(log, body, aliasBlue);
  return { aliasBlue, nativeBlue: !aliasBlue && requestsNativeDaybreak(route.provider, body) };
}

export async function compactDaybreakGuard(
  headers: Headers, model: string, substituteMain: boolean, ...args: Parameters<typeof createCodexAuthDispatchGuard>
): Promise<PhysicalHeaderGuard> {
  const regular = createCodexAuthDispatchGuard(...args);
  const stored = storedRosterBinding(args[0], substituteMain, headers);
  await resolveCredentialDaybreakModel(headers, model, { stored, native: true });
  const finalCredentials = (actual: Headers): void => {
    if (actual.get("authorization") !== headers.get("authorization")
      || actual.get("chatgpt-account-id") !== headers.get("chatgpt-account-id")
      || !daybreakGrantStillCurrent(actual, model, stored, undefined, undefined, true)) {
      throw new CodexDaybreakSelectionError("The current Codex credential no longer confirms this Daybreak Blue compact request.");
    }
  };
  return Object.assign((actual: Headers) => { regular?.(actual); finalCredentials(actual); }, { finalCredentials });
}

function storedRosterBinding(ctx: CodexAuthContext, substituteMain: boolean, actual: Headers) {
  if (ctx.kind === "main" && !substituteMain) return undefined;
  const account = actual.get("chatgpt-account-id");
  if (!account || (ctx.kind !== "main" && (ctx.chatgptAccountId !== account || actual.get("authorization") !== `Bearer ${ctx.accessToken}`))) {
    throw new CodexDaybreakSelectionError("The selected Codex account changed before the Daybreak Blue check.");
  }
  return ctx.kind === "pool" ? { accountId: ctx.accountId, credentialIdentity: `pool:${ctx.generation}:${account}` }
    : { accountId: MAIN_CODEX_ACCOUNT_ID, credentialIdentity: `main:${account}` };
}

function daybreakBody(parsed: OcxParsedRequest): Record<string, unknown> {
  const body = parsed._rawBody;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new CodexDaybreakSelectionError("Daybreak Blue requires a Responses request body.");
  }
  return body as Record<string, unknown>;
}

export async function prepareCodexDaybreakWire(
  parsed: OcxParsedRequest, provider: OcxProviderConfig, headers: Headers, logCtx: RequestLogContext,
  ctx: CodexAuthContext, substituteMain: boolean, nativeModel?: string,
): Promise<void> {
  const body = daybreakBody(parsed);
  const programs = daybreakBluePrograms(body.access_programs);
  const selected = buildResponsesTransport(provider, { headers });
  const actual = new Headers(selected.headers);
  const model = await resolveCredentialDaybreakModel(actual, nativeModel ?? provider.codexDaybreakModel, {
    stored: storedRosterBinding(ctx, substituteMain, actual), native: nativeModel !== undefined,
  });
  if (nativeModel) return; // Native requests already carry their concrete model and program.
  parsed.modelId = model;
  parsed._rawBody = { ...body, model, access_programs: programs };
  delete (parsed._rawBody as Record<string, unknown>).prompt_cache_retention;
  logCtx.preserveResolvedModelFromRoute = true;
  delete logCtx.resolvedModel;
  logCtx.wireModel = model;
}

/** A credential change may not replay the first account's program grant or silently switch models mid-turn. */
export function bindCodexDaybreakWire(
  adapter: ProviderAdapter, provider: OcxProviderConfig, routeModel: string, ctx: CodexAuthContext,
  substituteMain: boolean, nativeBlue = false,
): void {
  if (!isCanonicalOpenAiForwardProvider(provider) || (!nativeBlue && !isCodexDaybreakAlias(routeModel))) return;
  const build = adapter.buildRequest.bind(adapter);
  adapter.buildRequest = async (parsed, incoming) => {
    if (adapter.name !== "openai-responses") throw new CodexDaybreakSelectionError("Daybreak Blue requires the Codex Responses transport.");
    if (nativeBlue && (!requestsNativeDaybreak(provider, parsed._rawBody) || parsed.modelId !== routeModel)) {
      throw new CodexDaybreakSelectionError("The native Daybreak Blue model or program changed during preparation.");
    }
    const programs = daybreakBluePrograms(daybreakBody(parsed).access_programs);
    const expected = new Headers(buildResponsesTransport(provider, incoming).headers);
    const stored = storedRosterBinding(ctx, substituteMain, expected);
    const model = await resolveCredentialDaybreakModel(expected, parsed.modelId, { stored, native: nativeBlue });
    const built = await build({ ...parsed, _rawBody: { ...daybreakBody(parsed), model, access_programs: programs } }, incoming);
    const actual = new Headers(built.headers);
    if (built.outboundModelId !== model || !built.outboundDaybreakBlue || actual.get("authorization") !== expected.get("authorization")
      || actual.get("chatgpt-account-id") !== expected.get("chatgpt-account-id")) {
      built.releaseBodyObservation?.();
      throw new CodexDaybreakSelectionError("The prepared Codex model or credential changed after the Daybreak Blue check.");
    }
    daybreakReceipts.set(built, (outbound, current) => {
      if (current.kind !== ctx.kind || current.accountId !== ctx.accountId || outbound.get("authorization") !== expected.get("authorization")
        || outbound.get("chatgpt-account-id") !== expected.get("chatgpt-account-id")) return false;
      return daybreakGrantStillCurrent(outbound, model, stored, undefined, undefined, nativeBlue);
    });
    return built;
  };
}
