import { createHmac, randomBytes } from "node:crypto";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";
import { validCompactionSourceModels } from "../../config/schema/compaction-triggers";
import { isOpenAiOperatedResponsesDestination } from "../../providers/openai-tiers";
import { budgetableRequestText } from "../../responses/compaction-history-budget";
import { isLocalCompactionCheckpoint } from "../../responses/compaction-history-framing";
import { externalTaskInputOutput } from "../../responses/task-input";
import { CLIENT_ERROR_CONTRACTS, markProxyError, rememberProxyErrorMessage } from "../../lib/client-error-body";
import { markResponseNonReplayable } from "../../lib/upstream-retry";
import { affinityLaneFromRequest } from "../request-log-conversation";
import type { RequestLogContext } from "../request-log";
import type { HandleResponsesOptions } from "./core-options";
import { CompactionLoopGuard } from "./compaction-loop-guard";

const guard = new CompactionLoopGuard();
const HASH_KEY = randomBytes(32);
const digest = (value: string) => createHmac("sha256", HASH_KEY).update(value).digest("hex");
const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;

/** Task identity is broader than text-only history-removal eligibility. */
function taskIdentity(item: unknown): string | null {
  const text = budgetableRequestText(item);
  if (text !== null) return text;
  const message = record(item);
  if (!message) return null;
  if (!(typeof message.call_id === "string" && message.call_id.length > 0)) {
    const output = externalTaskInputOutput(message);
    if (output !== undefined) return JSON.stringify(output);
  }
  if (message.role !== "user" || (message.type !== undefined && message.type !== "message") || !Array.isArray(message.content)) return null;
  const parts = message.content.map(record);
  if (!parts.some(part => part?.type === "input_image" || part?.type === "input_file")) return null;
  const instruction = parts.filter(part => part?.type === "input_text" || part?.type === "text")
    .map(part => typeof part?.text === "string" ? part.text : "").join("\n");
  if (instruction.trim() && budgetableRequestText({ role: "user", content: instruction }) === null) return null;
  return JSON.stringify(message.content);
}

/** An explicit manual exemption requires every authoritative metadata copy to agree. */
function isManual(req: Request, body: Record<string, unknown>, options: HandleResponsesOptions): boolean {
  const copies: unknown[] = [];
  const header = req.headers.get("x-codex-turn-metadata");
  if (options.inboundTransport !== "websocket" && header !== null) copies.push(header);
  const client = record(body.client_metadata);
  if (client && Object.hasOwn(client, "x-codex-turn-metadata")) copies.push(client["x-codex-turn-metadata"]);
  return copies.length > 0 && copies.every(value => {
    if (typeof value !== "string" || value.length > 16_384) return false;
    try {
      const meta = record(JSON.parse(value));
      return meta?.request_kind === "compaction" && record(meta.compaction)?.trigger === "manual";
    } catch { return false; }
  });
}

/** Final-route opt-in. Returns a response only when a local, non-retryable circuit opens. */
export function prepareCompactionProtection(input: {
  req: Request; config: OcxConfig; logCtx: RequestLogContext; options: HandleResponsesOptions;
  parsed: OcxParsedRequest; provider: OcxProviderConfig; providerName: string; adapterName: string;
}): { refusal?: Response; accepted(): void } {
  const { req, config, logCtx, options, parsed, provider, providerName, adapterName } = input;
  delete parsed._compactionHistoryMaxTokens;
  const noop = { accepted() {} };
  const policy = config.compactionProtection;
  if (!policy || adapterName !== "openai-responses" || isOpenAiOperatedResponsesDestination(provider)
    || !validCompactionSourceModels(policy.sourceModels) || !Number.isSafeInteger(policy.historyMaxTokens)
    || policy.historyMaxTokens < 256 || policy.historyMaxTokens > 100_000
    || (policy.maxRapidCompactions !== undefined && (!Number.isSafeInteger(policy.maxRapidCompactions)
      || policy.maxRapidCompactions < 1 || policy.maxRapidCompactions > 10))) return noop;
  const selector = `${providerName}/${parsed.modelId}`;
  if (!policy.sourceModels.some(value => value === selector || value === `${providerName}/*`)) return noop;
  parsed._compactionHistoryMaxTokens = policy.historyMaxTokens;
  const body = record(parsed._rawBody);
  if (!body || !Array.isArray(body.input) || req.signal.aborted) return noop;
  const lane = affinityLaneFromRequest(req, logCtx, config, options.admission, { clientPrincipalId: parsed._admissionPrincipalId });
  if (!lane) return noop;
  const latest = body.input.findLast(item => taskIdentity(item) !== null);
  const text = taskIdentity(latest);
  const turn = record(body.client_metadata)?.turn_id;
  const turnId = typeof turn === "string" && turn.length > 0 && turn.length <= 512 ? digest(turn) : undefined;
  if (text === null && !turnId) return noop;
  const compact = parsed._compactionRequest === true || isLocalCompactionCheckpoint(body.input);
  const checked = guard.check({
    lane: digest(JSON.stringify([lane, selector])), task: text === null ? turnId! : digest(text), turn: turnId, compact,
    manual: compact && isManual(req, body, options), limit: policy.maxRapidCompactions ?? 3, now: Date.now(),
  });
  if (!checked.blocked) return { accepted: () => { if (!req.signal.aborted) checked.accepted(); } };
  const message = CLIENT_ERROR_CONTRACTS.compaction_loop_detected;
  const response = Response.json({ error: { type: "invalid_request_error", code: "compaction_loop_detected", param: null, message } }, { status: 400 });
  rememberProxyErrorMessage(logCtx, message, { status: 400, type: "invalid_request_error", code: "compaction_loop_detected" });
  markProxyError(response);
  markResponseNonReplayable(response);
  return { ...noop, refusal: response };
}
