import type { AdapterEventPreflight } from "../../adapters/run-turn-queue";
import { formatErrorResponse } from "../../bridge";
import { adapterFailureFromEvent } from "../../bridge/internal";
import { isProxyError, markOwnedFailure, markProxyError, proxyErrorCode } from "../../lib/client-error-body";
import { resolveClientRetryAfter } from "../../lib/retry-after";
import { resolveStallTimeoutSec } from "../../stall-timeout";
import type { AdapterEvent } from "../../types";
import { isCodexAppServerRefusalCode } from "./codex-app-server-refusal";

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

/** Adapters that run the turn in a child process, with the namespace of the failure codes each one owns. */
const LOCAL_AGENT_CODES: Readonly<Record<string, RegExp>> = {
  "agy-acp": /^agy_(?:acp_|login_required$)/,
  "cursor-acp": /^cursor_acp_/,
  "grok-acp": /^grok_acp_/,
  "vibe-acp": /^vibe_acp_/,
  "codex-app-server": /^codex_app_server_/,
  "step-cli": /^step_cli_/,
  "claude-cli": /^claude_(?:cli_|subscription_cooldown$|transcript_check_busy$)/,
  codebuddy: /^codebuddy_/,
  qoder: /^qoder_/,
};
const SHARED_CODES: ReadonlySet<string> = new Set(["unsupported_input_modality", "unsupported_capability", "timeout", "cli_not_found"]);

/** Whether this process built the refusal and labelled it with the code its body carries. */
export function isLocalAgentRefusalCode(response: Response, code: string | null | undefined, adapterId: string | undefined): boolean {
  return typeof code === "string" && (proxyErrorCode(response) === code
    || adapterId === "codex-app-server" && isProxyError(response) && isCodexAppServerRefusalCode(code));
}

/** The adapter's own message for these codes quotes the CLI, an account label or a proxy setting, so clients get this instead. */
const CLIENT_MESSAGES: ReadonlyMap<string, string> = new Map([
  ["claude_cli_not_logged_in", "Claude Code is not signed in. Run `claude` once on the OpenCodex host and sign in, then retry."],
  ["claude_cli_account_unavailable", "The Claude Code account this request needs is not available. Select another account or start a new conversation."],
  ["grok_acp_needs_login", "The selected Grok Build account is unavailable or signed out. Sign in on the OpenCodex host, then retry."],
  ["grok_acp_invalid_proxy", "Invalid proxy configuration for Grok Build (ACP)."],
]);

const isLocalAgent = (adapterName: string): boolean => Object.hasOwn(LOCAL_AGENT_CODES, adapterName);

/**
 * An adapter composes the text of a code in its own namespace from literals, numbers and the
 * caller's model or tool names. A generic code such as `model_not_found` needs the adapter's mark,
 * because other failures with that code quote their source.
 */
function attest(event: ErrorEvent, adapterName: string): boolean {
  const code = event.code;
  if (code === undefined || event.status === undefined || !isLocalAgent(adapterName)) return false;
  if (!isProxyError(event) && !SHARED_CODES.has(code) && !LOCAL_AGENT_CODES[adapterName]!.test(code)) return false;
  markOwnedFailure(event, CLIENT_MESSAGES.get(code));
  return true;
}

/** Name the failure that ends the turn in the request log, and vouch for its text to client projections. */
export function attestLocalAgentFailure(event: AdapterEvent, adapterName: string, logCtx: { errorCode?: string }): void {
  if (event.type === "error" && attest(event, adapterName)) logCtx.errorCode = event.code;
}

export async function* attestLocalAgentFailures(
  source: AsyncIterable<AdapterEvent>, adapterName: () => string, logCtx: { errorCode?: string },
): AsyncGenerator<AdapterEvent> {
  for await (const event of source) {
    attestLocalAgentFailure(event, adapterName(), logCtx);
    yield event;
  }
}

/** Longest turn clock the local adapters arm on their own, plus time for that clock to report first. */
const LOCAL_AGENT_TURN_SEC = 600;
const LOCAL_AGENT_TURN_GRACE_SEC = 30;

/**
 * A local agent ends its own turn on a wall clock and can stay silent until then, so the default
 * silence budget must outlast that clock. It stays finite, and a configured budget is used as is.
 */
export function localAgentStallTimeoutSec(
  adapterName: string, planned: number | undefined, configured: number | undefined, turnTimeoutMs: number | undefined,
): number | undefined {
  const budget = planned ?? configured;
  if (configured !== undefined || !isLocalAgent(adapterName)) return budget;
  const turnSec = Math.max(LOCAL_AGENT_TURN_SEC, Math.ceil((turnTimeoutMs ?? 0) / 1_000));
  return Math.max(resolveStallTimeoutSec(budget), turnSec + LOCAL_AGENT_TURN_GRACE_SEC);
}

/** How long an ACP start may hold the HTTP status back; `codex-app-server` has its own start hold. */
export const LOCAL_AGENT_START_HOLD_MS = 8_000;
export const holdsLocalAgentStart = (adapterName: string): boolean => isLocalAgent(adapterName) && adapterName.endsWith("-acp");

/** HTTP 503 with its retry advice for an agent that failed before any output, or `undefined`. */
export function localAgentUnavailableResponse(
  preflight: AdapterEventPreflight, adapterName: string, logCtx: { errorCode?: string },
): Response | undefined {
  const event = preflight.error;
  if (!event || preflight.replayUnsafe || event.status !== 503 || !attest(event, adapterName)) return undefined;
  const { httpStatus, error } = adapterFailureFromEvent(event, logCtx);
  logCtx.errorCode = event.code;
  const retryAfter = resolveClientRetryAfter({ status: httpStatus, message: error.message,
    upstreamRetryAfter: event.retryAfterSeconds === undefined ? null : String(event.retryAfterSeconds) });
  return markProxyError(formatErrorResponse(httpStatus, error.type, error.message, {
    code: error.code, classified: true, retryAfter, ...(event.retryable === false ? { explicitVeto: true } : {}),
  }), undefined, error.code ?? undefined);
}
