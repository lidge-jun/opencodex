/** Devin reasoning signatures across turns. */
import type { OcxAssistantMessage } from "../../types";
import { isProviderIssuedThinkingSignature } from "../../responses/reasoning-envelope";

const TYPED_SIGNATURE_PREFIX = "devin-sig1:";

export function encodeDevinSignature(signature: string, signatureType: string | undefined): string {
  return signatureType && !signatureType.includes(":")
    ? `${TYPED_SIGNATURE_PREFIX}${signatureType}:${signature}`
    : signature;
}

export function decodeDevinSignature(stored: string): { signature: string; signatureType?: string } {
  if (!stored.startsWith(TYPED_SIGNATURE_PREFIX)) return { signature: stored };
  const rest = stored.slice(TYPED_SIGNATURE_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0) return { signature: stored };
  return { signature: rest.slice(colon + 1), signatureType: rest.slice(0, colon) };
}

/** The assistant turn's reasoning for ChatMessagePrompt #11/#12/#18. */
export function devinAssistantReasoning(
  message: OcxAssistantMessage,
  modelId = "",
  withholdAnthropic = false,
): { thinking?: string; signature?: string; signature_type?: string } {
  const blocks = message.content.filter(
    (part): part is Extract<typeof part, { type: "thinking" }> => part.type === "thinking",
  );
  const textBlocks = blocks.filter(part => Boolean(part.thinking));
  const signatureOnly = blocks.filter(part => !part.thinking && isProviderIssuedThinkingSignature(part.signature));
  const text = textBlocks.map(part => part.thinking).join("\n");
  let stored: string | undefined;
  if (textBlocks.length === 1 && isProviderIssuedThinkingSignature(textBlocks[0]!.signature)) {
    stored = textBlocks[0]!.signature;
  } else if (textBlocks.length === 0 && signatureOnly.length === 1) {
    stored = signatureOnly[0]!.signature;
  } else if (textBlocks.length === 1 && signatureOnly.length === 1) {
    // Only the late trailer shape attests this text. The Responses parser can
    // fold reasoning around a call into one assistant message, so counting
    // blocks without checking their position can attach an unrelated signature.
    const textIndex = message.content.indexOf(textBlocks[0]!);
    if (message.content[textIndex + 1] === signatureOnly[0]) stored = signatureOnly[0]!.signature;
  }
  let decoded = stored ? decodeDevinSignature(stored) : undefined;
  if (decoded && withholdAnthropic && signatureTypeFor(decoded, modelId) === "anthropic") decoded = undefined;
  return {
    ...(text ? { thinking: text } : {}),
    ...(decoded ? { signature: decoded.signature } : {}),
    ...(decoded?.signatureType ? { signature_type: decoded.signatureType } : {}),
  };
}

/** A stored signature from before its type was recorded falls back to the model being called. */
function signatureTypeFor(decoded: { signatureType?: string }, modelId: string): string | undefined {
  return decoded.signatureType ?? (/claude/i.test(modelId) ? "anthropic" : undefined);
}

/** True when the mapped history replays a Claude signature. */
export function hasAnthropicSignature(items: ReadonlyArray<{ signature?: string; signature_type?: string }>, modelId: string): boolean {
  return items.some(item => Boolean(item.signature) && signatureTypeFor({ signatureType: item.signature_type }, modelId) === "anthropic");
}
