import { isConfirmedComboExhaustion, isOpenRouterWeightExceedsBudget, isStructuredExhaustionIdentity, upstreamEnvelopeRootCode } from "../../combos/failover";
import { carryProxyError } from "../../lib/client-error-body";
import { carryReplayRefusal } from "../../lib/upstream-retry";
import { readQuotaResetAt } from "../../providers/key-failover";
import { normalizeUpstreamErrorText } from "./core-errors";

export async function readQuotaRefusal(response: Response, signal?: AbortSignal): Promise<{
  response: Response; at: number | undefined; quotaExhausted: boolean; text: string;
}> {
  const peeked = await readQuotaResetAt(response, { signal });
  carryReplayRefusal(response, peeked.response);
  carryProxyError(response, peeked.response);
  const refusal = normalizeUpstreamErrorText(peeked.text, "");
  // The complete message belongs to the request-local budget classification. The pool spent
  // marker keeps the former bounded evidence, so a longer 429 body cannot newly prove spent.
  let budgetMessage = refusal.completeMessage ?? refusal.message ?? refusal.safeText;
  let spentMessage = refusal.message ?? refusal.safeText;
  if (refusal.completeMessage === undefined && refusal.message === undefined) {
    try {
      JSON.parse(peeked.text);
      budgetMessage = "";
      spentMessage = "";
    } catch {
      // Plain text keeps the bounded diagnostic as its message.
    }
  }
  const rootCode = upstreamEnvelopeRootCode(peeked.text);
  const budgetRefusal = !isStructuredExhaustionIdentity(rootCode) && !isStructuredExhaustionIdentity(refusal.type)
    && isOpenRouterWeightExceedsBudget(response.status, budgetMessage, refusal.code ?? refusal.type);
  return {
    response: peeked.response,
    at: peeked.at,
    quotaExhausted: budgetRefusal || isConfirmedComboExhaustion(response.status, spentMessage, refusal.code, refusal.type)
      || (isStructuredExhaustionIdentity(refusal.type) && isConfirmedComboExhaustion(response.status, spentMessage, undefined, refusal.type)),
    text: peeked.text,
  };
}
