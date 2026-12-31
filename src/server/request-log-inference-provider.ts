import type { AdapterTierMetadata } from "../providers/fastwire";
import type { PersistedUsageAttempt } from "../usage/log";
import { inferenceProviderField, type InferenceProviderFields } from "../usage/inference-provider";
import type { RequestLogContext } from "./request-log";

export { inferenceProviderField, type InferenceProviderFields };

const activeObserver = new WeakMap<RequestLogContext, AdapterTierMetadata | undefined>();

/**
 * Clear any value left by an earlier send, then write the value this send observes into the
 * request context and into the live attempt. A send whose response never names a provider
 * (a failure before the first byte, or a gateway that omits the field) leaves both unset.
 * An observer that a later send has replaced is ignored, so a late chunk of an old response
 * cannot overwrite the provider of the send that followed it.
 */
export function bindInferenceProviderLog(
  logCtx: RequestLogContext,
  attempt: PersistedUsageAttempt | undefined,
  metadata: AdapterTierMetadata | undefined,
): void {
  delete logCtx.inferenceProvider;
  if (attempt) delete attempt.inferenceProvider;
  activeObserver.set(logCtx, metadata);
  metadata?.bindInferenceProviderSink?.(inferenceProvider => {
    if (activeObserver.get(logCtx) !== metadata) return;
    logCtx.inferenceProvider = inferenceProvider;
    if (attempt) attempt.inferenceProvider = inferenceProvider;
  });
}
