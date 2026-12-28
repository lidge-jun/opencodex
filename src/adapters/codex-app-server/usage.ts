/**
 * Official 0-turn `account/rateLimits/read` + `account/rateLimits/updated` quota probe for the
 * separate `codex-app-server` provider adapter.
 *
 * Never starts a thread or turn: performs `initialize` -> `initialized` -> `account/read` ->
 * `account/rateLimits/read` over stdio against the isolated profile `CODEX_HOME`, folds
 * `limitId`-matched `account/rateLimits/updated` notifications, normalizes into the unified
 * 5-hour / weekly / monthly / status shape, and always tears down the child process tree cleanly.
 */
import type { OcxProviderConfig } from "../../types";
import { readCodexAppServerExecutable, resolveCodexAppServerBinary } from "./binary";
import {
  CodexAppServerClient,
  CodexAppServerRpcError,
  CodexAppServerTimeoutError,
  type CodexAppServerSpawn,
  type CodexTurnWorkspace,
} from "./client";
import type { CodexAppServerProfile, CodexAppServerProfileAuthKind } from "./profiles";
import {
  isRecord,
  mergeRateLimitsUpdate,
  parseRateLimitsResponse,
  type CodexAppServerUsageFailureCode,
  type CodexAppServerUsageResult,
} from "./usage-parse";
import { disabledFeatures } from "../../features/kill-switches";

export {
  mergeRateLimitsUpdate,
  parseRateLimitWindow,
  parseRateLimitsResponse,
  type CodexAppServerCredits,
  type CodexAppServerQuotaWindow,
  type CodexAppServerUsageFailureCode,
  type CodexAppServerUsageResult,
  type CodexAppServerUsageStatus,
} from "./usage-parse";

const DEFAULT_USAGE_TIMEOUT_MS = 15_000;
const AUTH_ERROR_RE = /\b(?:auth(?:entication|orization)?[ _-]?required|not (?:signed|logged) in|sign[ -]?in|log[ -]?in|unauthori[sz]ed|requires[ _-]?openai[ _-]?auth|401)\b/i;
const CHATGPT_RATE_LIMITS_ONLY_RE = /chatgpt authentication required to read rate limits/i;

/** Classify an RPC/process probe error into `needs_login` vs `unavailable`. */
export function classifyUsageProbeError(
  error: unknown,
  authKind?: CodexAppServerProfileAuthKind,
): "needs_login" | "unavailable" {
  const message = error instanceof Error
    ? error.message
    : isRecord(error) && typeof error.message === "string"
      ? error.message
      : "";
  if (authKind === "api_key" && CHATGPT_RATE_LIMITS_ONLY_RE.test(message)) {
    return "unavailable";
  }
  if (error instanceof CodexAppServerRpcError) {
    if (error.rpcCode === -32000 || error.rpcCode === 401) return "needs_login";
    if (AUTH_ERROR_RE.test(error.message)) return "needs_login";
    return "unavailable";
  }
  if (isRecord(error)) {
    if (error.code === -32000 || error.code === 401) return "needs_login";
    if (message && AUTH_ERROR_RE.test(message)) return "needs_login";
    return "unavailable";
  }
  if (message && AUTH_ERROR_RE.test(message)) return "needs_login";
  return "unavailable";
}

export interface ProbeCodexAppServerUsageOptions {
  profile: Pick<CodexAppServerProfile, "name" | "codexHome"> & { authKind?: CodexAppServerProfileAuthKind };
  binary?: string;
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  configDir?: string;
  hostEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  spawn?: CodexAppServerSpawn;
  createWorkspace?: () => Promise<CodexTurnWorkspace>;
}

function parseAccountInfo(raw: unknown): {
  needsLogin: boolean;
  authKind?: CodexAppServerProfileAuthKind;
  email?: string;
  planType?: string;
} {
  if (!isRecord(raw)) return { needsLogin: false };
  const account = isRecord(raw.account) ? raw.account : null;
  if (!account && raw.requiresOpenaiAuth === true) {
    return { needsLogin: true, authKind: "none" };
  }
  if (!account) return { needsLogin: false };
  const type = typeof account.type === "string" ? account.type : "";
  const authKind: CodexAppServerProfileAuthKind | undefined =
    type === "chatgpt" ? "siwc" : type === "apiKey" ? "api_key" : undefined;
  const email = typeof account.email === "string" && account.email.trim() ? account.email.trim() : undefined;
  const planType = typeof account.planType === "string" && account.planType.trim() ? account.planType.trim() : undefined;
  return {
    needsLogin: false,
    ...(authKind ? { authKind } : {}),
    ...(email ? { email } : {}),
    ...(planType ? { planType } : {}),
  };
}

/**
 * Run a 0-turn `codex app-server` usage probe (`initialize` -> `account/read` ->
 * `account/rateLimits/read`) against the isolated profile `CODEX_HOME`.
 */
export async function probeCodexAppServerUsage(
  options: ProbeCodexAppServerUsageOptions,
): Promise<CodexAppServerUsageResult> {
  // A poller can outlive the request that started it, so this asks for the switches as they are now.
  if (disabledFeatures().has("codex-app-server")) {
    return { status: "unavailable", profileName: options.profile.name, quota: null, failureCode: "feature_disabled", updatedAt: Date.now() };
  }
  const started = Date.now();
  const budgetMs = Math.max(50, options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS);
  const remainingMs = (): number => Math.max(1, budgetMs - (Date.now() - started));

  const binary = options.binary ?? resolveCodexAppServerBinary(options.hostEnv ?? process.env);
  const executable = binary ? readCodexAppServerExecutable(binary) : undefined;
  if (!executable) {
    return {
      status: "unavailable",
      profileName: options.profile.name,
      quota: null,
      failureCode: "binary_missing",
      updatedAt: Date.now(),
    };
  }

  let client: CodexAppServerClient | undefined;
  let resolvedAuthKind: CodexAppServerProfileAuthKind | undefined = options.profile.authKind;
  let captureUpdates = false;
  const pendingUpdates: unknown[] = [];

  try {
    client = await CodexAppServerClient.spawn({
      binary: executable,
      profile: options.profile,
      provider: options.provider,
      configDir: options.configDir,
      hostEnv: options.hostEnv,
      spawn: options.spawn,
      createWorkspace: options.createWorkspace,
    });

    client.onNotification((method, params) => {
      if (captureUpdates && method === "account/rateLimits/updated") {
        pendingUpdates.push(params);
      }
    });

    await client.initialize({ timeoutMs: remainingMs(), signal: options.signal });

    let accountMeta: ReturnType<typeof parseAccountInfo> = { needsLogin: false };
    try {
      const accountRaw = await client.readAccount({ refreshToken: false }, { timeoutMs: remainingMs(), signal: options.signal });
      accountMeta = parseAccountInfo(accountRaw);
      if (accountMeta.authKind) resolvedAuthKind = accountMeta.authKind;
    } catch (error) {
      if (classifyUsageProbeError(error, resolvedAuthKind) === "needs_login") {
        return {
          status: "needs_login",
          profileName: options.profile.name,
          ...(resolvedAuthKind ? { authKind: resolvedAuthKind } : {}),
          quota: null,
          failureCode: "needs_login",
          updatedAt: Date.now(),
        };
      }
      if (error instanceof CodexAppServerTimeoutError) throw error;
    }

    if (accountMeta.needsLogin) {
      return {
        status: "needs_login",
        profileName: options.profile.name,
        authKind: "none",
        quota: null,
        failureCode: "needs_login",
        updatedAt: Date.now(),
      };
    }

    // Signed-in API-key profiles do not have ChatGPT subscription rate limits; never misreport as needs_login.
    if (accountMeta.authKind === "api_key") {
      return {
        status: "unavailable",
        profileName: options.profile.name,
        authKind: "api_key",
        quota: null,
        failureCode: "unsupported_auth_mode",
        updatedAt: Date.now(),
      };
    }

    captureUpdates = true;
    const rateLimitsRaw = await client.readRateLimits(
      { excludeResetCreditDetails: true },
      { timeoutMs: remainingMs(), signal: options.signal },
    );

    let result = parseRateLimitsResponse(rateLimitsRaw, Date.now());
    for (const update of pendingUpdates) {
      result = mergeRateLimitsUpdate(result, update, Date.now());
    }

    return {
      ...result,
      profileName: options.profile.name,
      ...(resolvedAuthKind ? { authKind: resolvedAuthKind } : {}),
      ...(accountMeta.email ? { email: accountMeta.email } : {}),
      ...(result.planType ?? accountMeta.planType ? { planType: result.planType ?? accountMeta.planType } : {}),
    };
  } catch (error) {
    const classified = classifyUsageProbeError(error, resolvedAuthKind);
    const failureCode: CodexAppServerUsageFailureCode =
      classified === "needs_login"
        ? "needs_login"
        : error instanceof CodexAppServerTimeoutError
          ? "timeout"
          : resolvedAuthKind === "api_key"
            ? "unsupported_auth_mode"
            : "unavailable";
    return {
      status: classified,
      profileName: options.profile.name,
      ...(resolvedAuthKind ? { authKind: resolvedAuthKind } : {}),
      quota: null,
      failureCode,
      updatedAt: Date.now(),
    };
  } finally {
    if (client) {
      await client.close().catch(() => {});
    }
  }
}
