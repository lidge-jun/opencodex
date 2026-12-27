/**
 * Separate `Codex (App Server)` (`codex-app-server`) ProviderAdapter speaking official
 * `codex app-server` JSON-RPC over stdio.
 *
 * Completely independent from `OpenAI (Codex OAuth)` (`openai-codex`):
 * - Uses isolated named `CODEX_HOME` profiles (`profiles.ts`), never `~/.codex` or `auth.json` pool.
 * - Enforces the D8 SIWC no-account-rotation guard (`policy.ts`) before spawning any child.
 * - `runTurn`-only; all failures use fixed proxy wording (`retryable: false`) so child stderr and
 *   internal error text never reach the client.
 */
import { debugProviderDiagnostic } from "../../lib/debug";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig, OcxUsage } from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import {
  CODEX_APP_SERVER_INSTALL_HINT,
  readCodexAppServerExecutable,
  resolveCodexAppServerBinary,
} from "./binary";
import {
  CodexAppServerCleanupError,
  CodexAppServerClient,
  CodexAppServerRpcError,
  CodexAppServerTimeoutError,
  type CodexAppServerSpawn,
  type CodexTurnWorkspace,
} from "./client";
import {
  codexAppServerTurnPolicyRefusal,
  type CodexAppServerSelectionMode,
  type CodexAppServerSelectionTrigger,
} from "./policy";
import {
  InvalidProviderEgressError,
  getCodexAppServerProfile,
  getSelectedCodexAppServerProfile,
  type CodexAppServerProfile,
} from "./profiles";
import {
  MAX_RPC_LINE_BYTES,
  buildCodexAppServerPrompt,
  extractConfiguredMcpServerNames,
  extractDiscoveredSkillPaths,
  mapNotificationToAdapterEvent,
  parseTokenUsageNotification,
} from "./protocol";

/** Identity URL only: the transport is stdio JSON-RPC and this URL is never fetched. */
export const CODEX_APP_SERVER_IDENTITY_URL = "https://developers.openai.com/codex/app-server";

const DEFAULT_TURN_TIMEOUT_MS = 10 * 60 * 1000;
const INTERRUPT_SETTLE_MS = 3_000;

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

export type CodexAppServerFailureCode =
  | "codex_app_server_unavailable"
  | "codex_app_server_auth_required"
  | "codex_app_server_rate_limited"
  | "codex_app_server_protocol"
  | "codex_app_server_timeout"
  | "codex_app_server_invalid_proxy"
  | "codex_app_server_profile_unavailable";

const FAILURE_MESSAGES: Record<CodexAppServerFailureCode, string> = {
  codex_app_server_unavailable: "Codex (App Server) could not be started.",
  codex_app_server_auth_required: "Codex (App Server) profile is not signed in. Sign in to this isolated profile and retry.",
  codex_app_server_rate_limited: "Codex (App Server) reported a usage or rate limit. OpenCodex does not auto-rotate SIWC accounts or fall back to the OpenAI OAuth pool.",
  codex_app_server_protocol: "Codex (App Server) ended the turn without a valid JSON-RPC completion.",
  codex_app_server_timeout: "Codex (App Server) did not finish the turn in time.",
  codex_app_server_invalid_proxy: "The Codex (App Server) provider proxy configuration is invalid.",
  codex_app_server_profile_unavailable: "The selected Codex (App Server) profile is missing or not private.",
};

export function codexAppServerFailure(code: CodexAppServerFailureCode, detail?: string): ErrorEvent {
  debugProviderDiagnostic("codex-app-server", "failure", { code });
  const message = detail ? `${FAILURE_MESSAGES[code]} (${detail})` : FAILURE_MESSAGES[code];
  if (code === "codex_app_server_auth_required") {
    return { type: "error", status: 401, errorType: "authentication_error", code, message, retryable: false };
  }
  if (code === "codex_app_server_rate_limited") {
    return { type: "error", status: 429, errorType: "rate_limit_error", code, message, retryable: false };
  }
  if (code === "codex_app_server_invalid_proxy" || code === "codex_app_server_profile_unavailable") {
    return { type: "error", status: 400, errorType: "invalid_request_error", code, message, retryable: false };
  }
  const status = code === "codex_app_server_unavailable" ? 503 : 502;
  return {
    type: "error",
    status,
    errorType: status === 503 ? "api_error" : "upstream_error",
    code,
    message,
    retryable: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function classifyTurnError(error: unknown): CodexAppServerFailureCode {
  if (!isRecord(error)) return "codex_app_server_protocol";
  const info = error.codexErrorInfo;
  if (info === "unauthorized") return "codex_app_server_auth_required";
  if (
    info === "rateLimitExceeded"
    || info === "usageLimitExceeded"
    || info === "sessionBudgetExceeded"
    || info === "apiKeySpendLimitExceeded"
    || info === "projectSpendLimitExceeded"
    || info === "organizationSpendLimitExceeded"
    || info === "gatewaySpendLimitExceeded"
  ) {
    return "codex_app_server_rate_limited";
  }
  return "codex_app_server_protocol";
}

function classifyRpcFailure(error: unknown): CodexAppServerFailureCode {
  if (error instanceof CodexAppServerTimeoutError) return "codex_app_server_timeout";
  if (error instanceof CodexAppServerRpcError) {
    if (error.rpcCode === -32000 || error.rpcCode === 401) return "codex_app_server_auth_required";
    if (error.rpcCode === 429) return "codex_app_server_rate_limited";
  }
  return "codex_app_server_protocol";
}

export interface CodexAppServerAdapterDeps {
  configDir?: string;
  profilesRoot?: string;
  defaultCodexHome?: string;
  /** Explicit manually selected profile name; falls back to persisted manual selection. */
  profileName?: string;
  selectionMode?: CodexAppServerSelectionMode;
  candidateProfiles?: readonly string[];
  triggeredBy?: CodexAppServerSelectionTrigger;
  allowOpenAiCodexPoolFallback?: boolean;
  resolveBinary?: () => string | undefined;
  spawn?: CodexAppServerSpawn;
  createWorkspace?: () => Promise<CodexTurnWorkspace>;
  hostEnv?: NodeJS.ProcessEnv;
  clientVersion?: string;
  turnTimeoutMs?: number;
}

export function createCodexAppServerAdapter(
  provider: OcxProviderConfig,
  deps: CodexAppServerAdapterDeps = {},
): ProviderAdapter {
  const resolveBinary = deps.resolveBinary ?? (() => resolveCodexAppServerBinary(deps.hostEnv ?? process.env));
  const turnTimeoutMs = deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;

  return {
    name: "codex-app-server",
    reportsPhysicalSends: true,

    buildRequest() {
      return { url: provider.baseUrl || CODEX_APP_SERVER_IDENTITY_URL, method: "POST", headers: {}, body: "" };
    },

    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield codexAppServerFailure("codex_app_server_protocol", "runTurn only");
    },

    async runTurn(parsed: OcxParsedRequest, incoming: IncomingMeta, emit: (event: AdapterEvent) => void) {
      if (incoming.abortSignal?.aborted) return;

      const selectedProfileName = deps.profileName ?? getSelectedCodexAppServerProfile({ configDir: deps.configDir });
      let profile: CodexAppServerProfile | undefined;
      if (selectedProfileName) {
        try {
          profile = getCodexAppServerProfile(selectedProfileName, {
            configDir: deps.configDir,
            profilesRoot: deps.profilesRoot,
            defaultCodexHome: deps.defaultCodexHome,
          });
        } catch {
          profile = undefined;
        }
      }

      const policyRefusal = codexAppServerTurnPolicyRefusal({
        authKind: profile?.authKind ?? "unknown",
        selectionMode: deps.selectionMode ?? "manual",
        profileName: selectedProfileName,
        candidateProfiles: deps.candidateProfiles,
        triggeredBy: deps.triggeredBy,
        allowOpenAiCodexPoolFallback: deps.allowOpenAiCodexPoolFallback,
      });
      if (policyRefusal) {
        emit({
          type: "error",
          status: policyRefusal.status,
          errorType: policyRefusal.errorType,
          code: policyRefusal.code,
          message: policyRefusal.message,
          retryable: false,
        });
        return;
      }

      if (!profile) {
        emit(codexAppServerFailure("codex_app_server_profile_unavailable"));
        return;
      }

      const binary = resolveBinary();
      const executable = binary ? readCodexAppServerExecutable(binary) : undefined;
      if (!executable) {
        emit(codexAppServerFailure("codex_app_server_unavailable", CODEX_APP_SERVER_INSTALL_HINT));
        return;
      }

      await driveTurn(executable, profile, parsed, incoming, emit);
    },
  };

  async function driveTurn(
    binary: string,
    profile: CodexAppServerProfile,
    parsed: OcxParsedRequest,
    incoming: IncomingMeta,
    emit: (event: AdapterEvent) => void,
  ): Promise<void> {
    const promptText = buildCodexAppServerPrompt(parsed);
    if (Buffer.byteLength(promptText, "utf8") > MAX_RPC_LINE_BYTES) {
      emit(codexAppServerFailure("codex_app_server_protocol", "prompt exceeds frame limit"));
      return;
    }

    let client: CodexAppServerClient;
    try {
      client = await CodexAppServerClient.spawn({
        binary,
        profile,
        provider,
        configDir: deps.configDir,
        hostEnv: deps.hostEnv,
        clientVersion: deps.clientVersion,
        spawn: deps.spawn,
        createWorkspace: deps.createWorkspace,
      });
    } catch (error) {
      if (error instanceof InvalidProviderEgressError) {
        emit(codexAppServerFailure("codex_app_server_invalid_proxy"));
        return;
      }
      emit(codexAppServerFailure("codex_app_server_unavailable", CODEX_APP_SERVER_INSTALL_HINT));
      return;
    }

    let settled = false;
    let cancelling = false;
    let interruptSent = false;
    let turnStarted = false;
    let threadId: string | undefined;
    let turnId: string | undefined;
    let lastUsage: OcxUsage | undefined;
    let outcome: { event?: AdapterEvent; error?: unknown } | undefined;
    let resolveTurn!: () => void;
    const finished = new Promise<void>(resolve => { resolveTurn = resolve; });
    const timers: ReturnType<typeof setTimeout>[] = [];

    const finish = (result: { event?: AdapterEvent; error?: unknown }): void => {
      if (settled) return;
      settled = true;
      outcome = result;
      resolveTurn();
    };

    const sendInterrupt = (): void => {
      if (settled || interruptSent || !threadId || !turnId) return;
      interruptSent = true;
      void client.interruptTurn(threadId, turnId, { timeoutMs: INTERRUPT_SETTLE_MS }).catch(() => {});
      timers.push(setTimeout(() => finish({}), INTERRUPT_SETTLE_MS));
    };

    const onAbort = (): void => {
      if (settled || cancelling) return;
      cancelling = true;
      if (threadId && turnId) {
        sendInterrupt();
      } else if (threadId && turnStarted) {
        timers.push(setTimeout(() => finish({}), INTERRUPT_SETTLE_MS));
      } else {
        finish({});
      }
    };

    const unsubscribeNotify = client.onNotification((method, params) => {
      if (settled || !threadId) return;
      if (!turnId && isRecord(params) && params.threadId === threadId) {
        if (typeof params.turnId === "string" && params.turnId) {
          turnId = params.turnId;
          if (cancelling) sendInterrupt();
        } else if (method === "turn/started" && isRecord(params.turn) && typeof params.turn.id === "string" && params.turn.id) {
          turnId = params.turn.id;
          if (cancelling) sendInterrupt();
        }
      }
      if (method === "thread/tokenUsage/updated") {
        const usage = parseTokenUsageNotification(params, threadId, turnId);
        if (usage) lastUsage = usage;
        return;
      }
      if (method === "turn/completed" && isRecord(params) && params.threadId === threadId && isRecord(params.turn)) {
        const completedId = typeof params.turn.id === "string" ? params.turn.id : undefined;
        if (turnId && completedId && completedId !== turnId) return;
        const status = params.turn.status;
        if (status === "completed") {
          finish({ event: { type: "done", ...(lastUsage ? { usage: lastUsage } : {}) } });
          return;
        }
        if (status === "interrupted") {
          finish(cancelling ? {} : { event: codexAppServerFailure("codex_app_server_protocol", "turn interrupted") });
          return;
        }
        const code = classifyTurnError(params.turn.error);
        finish({ event: codexAppServerFailure(code) });
        return;
      }
      if (!cancelling) {
        const event = mapNotificationToAdapterEvent(method, params, threadId, turnId);
        if (event) emit(event);
      }
    });

    const unsubscribeDisconnect = client.onDisconnect(() => {
      if (settled) return;
      if (cancelling) {
        finish({});
        return;
      }
      finish({ event: codexAppServerFailure("codex_app_server_protocol", "child exited before turn completed") });
    });

    incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });
    timers.push(setTimeout(() => finish({ event: codexAppServerFailure("codex_app_server_timeout") }), turnTimeoutMs));

    const sendDecision = incoming.sendBudget?.reserveDispatch({
      sendClass: "transient",
      targetKey: CODEX_APP_SERVER_IDENTITY_URL,
    });
    if (sendDecision && !sendDecision.allowed) {
      finish({ error: new SendBudgetExhaustedError() });
    } else {
      const permit = sendDecision?.permit;
      const run = async (): Promise<void> => {
        try {
          await client.initialize({ timeoutMs: Math.min(30_000, turnTimeoutMs), signal: incoming.abortSignal });
          if (settled || cancelling) return;

          // Fail-closed enumeration of profile/layered MCP servers and host skills before thread/start.
          const setupTimeoutMs = Math.min(30_000, turnTimeoutMs);
          const [configRes, skillsRes] = await Promise.all([
            client.readConfig({ timeoutMs: setupTimeoutMs, signal: incoming.abortSignal }),
            client.listSkills({ timeoutMs: setupTimeoutMs, signal: incoming.abortSignal }),
          ]);
          if (settled || cancelling) return;
          if (!isRecord(configRes) || !isRecord(configRes.config) || !isRecord(skillsRes) || !Array.isArray(skillsRes.data)) {
            finish({ event: codexAppServerFailure("codex_app_server_protocol", "could not enumerate MCP servers and skills for lockdown") });
            return;
          }
          const disabledMcpServers = extractConfiguredMcpServerNames(configRes);
          const disabledSkillPaths = extractDiscoveredSkillPaths(skillsRes);

          const rawSystem = parsed.context.systemPrompt;
          const developerInstructions = Array.isArray(rawSystem)
            ? rawSystem.filter(Boolean).join("\n\n") || undefined
            : typeof rawSystem === "string" && rawSystem
              ? rawSystem
              : undefined;

          const threadRes = await client.startThread(
            {
              model: parsed.modelId || undefined,
              developerInstructions,
              disabledMcpServers,
              disabledSkillPaths,
            },
            { timeoutMs: setupTimeoutMs, signal: incoming.abortSignal },
          );
          const threadObj = isRecord(threadRes.thread) ? threadRes.thread : undefined;
          if (!threadObj || typeof threadObj.id !== "string" || !threadObj.id) {
            finish({ event: codexAppServerFailure("codex_app_server_protocol", "thread/start returned no thread id") });
            return;
          }
          threadId = threadObj.id;
          if (settled || cancelling) return;

          let beforeSendError: unknown;
          try {
            incoming.beforePhysicalSend?.();
          } catch (error) {
            beforeSendError = error;
          }
          if (beforeSendError !== undefined) {
            finish({ error: beforeSendError });
            return;
          }
          if (permit && !permit.use()) {
            finish({ error: new SendBudgetExhaustedError() });
            return;
          }
          incoming.onPhysicalSend?.({ ordinal: 1 });
          turnStarted = true;

          const turnRes = await client.startTurn(
            {
              threadId,
              text: promptText,
              model: parsed.modelId || undefined,
              effort: parsed.options.reasoning || undefined,
            },
            { timeoutMs: Math.min(30_000, turnTimeoutMs) },
          );
          const turnObj = isRecord(turnRes.turn) ? turnRes.turn : undefined;
          if (!turnObj || typeof turnObj.id !== "string" || !turnObj.id) {
            finish({ event: codexAppServerFailure("codex_app_server_protocol", "turn/start returned no turn id") });
            return;
          }
          turnId = turnObj.id;
          if (cancelling) sendInterrupt();
        } catch (error) {
          if (cancelling || incoming.abortSignal?.aborted) {
            finish({});
          } else {
            finish({ event: codexAppServerFailure(classifyRpcFailure(error)) });
          }
        }
      };

      const dispatchPromise = permit?.execute ? permit.execute(run) : run();
      void dispatchPromise.catch(error => finish({ error })).finally(() => permit?.release());
    }

    await finished;

    for (const timer of timers) clearTimeout(timer);
    incoming.abortSignal?.removeEventListener("abort", onAbort);
    unsubscribeNotify();
    unsubscribeDisconnect();

    let cleanupError: unknown;
    try {
      await client.close();
    } catch (error) {
      cleanupError = error;
    }

    if (outcome?.error) throw outcome.error;
    const resultEvent = outcome?.event && !(cancelling && outcome.event.type === "error") ? outcome.event : undefined;
    if (resultEvent) emit(resultEvent);
    if (cleanupError) {
      if (resultEvent) {
        console.warn(cleanupError instanceof Error ? cleanupError.message : "Codex (App Server) cleanup failed.");
      } else if (cleanupError instanceof CodexAppServerCleanupError) {
        emit(codexAppServerFailure("codex_app_server_protocol", "cleanup unconfirmed"));
      } else {
        throw cleanupError;
      }
    }
  }
}
