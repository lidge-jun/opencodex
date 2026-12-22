import type { OcxParsedRequest, OcxProviderConfig } from "../../types";
import { requiresPlaintextReasoningReplay } from "../../adapters/openai-responses/passthrough";
import { destinationDecodesNativeCompactionBlob } from "../../providers/openai-tiers-destination";
import { resolvedAdapterWire } from "../../responses/continuation-ownership";
import { compactReplayBodyHasReadableContinuation, compactReplayRejectionMemoApplied } from "./core-replay";

/** Snapshot the routed compact input before a replay scope binding can strip refused items. */
export function compactReplayInputSnapshot(parsed: Pick<OcxParsedRequest, "_rawBody">): unknown[] | undefined {
  const input = (parsed._rawBody as { input?: unknown } | undefined)?.input;
  return Array.isArray(input) ? [...input] : undefined;
}

/**
 * True when the rejection memo stripped refused reasoning from a routed compact body and nothing
 * readable remains for the serving destination. Shared by the initial send and by key rotation,
 * which rebinds the replay scope and rebuilds the body without passing the initial check again.
 */
export function routedCompactLacksReadableHistory(args: {
  parsed: OcxParsedRequest;
  provider: OcxProviderConfig;
  adapterName: string;
  beforeInput: unknown[] | undefined;
}): boolean {
  const { parsed, provider } = args;
  if (!compactReplayRejectionMemoApplied({
    beforeInput: args.beforeInput, afterBody: parsed._rawBody, scope: parsed._reasoningReplayScope,
  })) return false;
  // Every Responses serializer uses the same destination-preserve gate; translated adapters
  // rebuild reasoning from parsed context and never consume the raw content channel this way.
  const responsesAdapter = resolvedAdapterWire(args.adapterName) === "openai-responses";
  return !compactReplayBodyHasReadableContinuation(parsed._rawBody, {
    stripReasoningCiphertext: parsed._stripReasoningEncryptedContent === true
      || (responsesAdapter && requiresPlaintextReasoningReplay(provider)),
    ignoreReasoningContent: responsesAdapter && provider.preserveResponsesReasoningContent !== true,
    ignoreReasoningItems: responsesAdapter && provider.dropResponsesReasoningItems === true,
    destinationDecodesNativeCompactionBlob: responsesAdapter && destinationDecodesNativeCompactionBlob(provider),
    stripNativeCompactionEncryptedContent: parsed._stripNativeCompactionEncryptedContent === true
      || parsed._stripReasoningEncryptedContent === true,
  });
}
