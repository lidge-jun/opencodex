import { anthropicReplayTag, holdsManagedHistory } from "../../responses/anthropic-replay-binding";
import { nativeReasoningTagMatches } from "../../responses/reasoning-replay-cache";
import type { OcxParsedRequest, OcxProviderConfig } from "../../types";
import { stripNativeReasoningBlobs } from "./native-reasoning-strip";

/** A later tool round can still contain another account's opaque state, so check every carrier. */
export function bindAnthropicReplay(parsed: OcxParsedRequest, adapterName: string, provider: OcxProviderConfig): ReadonlySet<string> | undefined {
  const granted = adapterName === "anthropic" && !!provider.modelPersistent && Object.hasOwn(provider.modelPersistent, parsed.modelId);
  if (!parsed._anthropicReasoningReplay || !granted && !holdsManagedHistory(parsed)) return;
  const accepted = new Set<string>();
  const rejected = new Set<string>();
  for (const { tag, fingerprint } of parsed._anthropicReasoningReplay.values()) {
    if (nativeReasoningTagMatches(anthropicReplayTag(parsed._reasoningReplayScope, fingerprint), tag)) accepted.add(tag);
    else rejected.add(tag);
  }
  if (!rejected.size) return accepted;
  for (const tag of rejected) accepted.delete(tag);
  const denied = (tag?: string) => tag !== undefined && rejected.has(tag);
  stripNativeReasoningBlobs(parsed, blob => denied(parsed._anthropicReasoningReplay?.get(blob)?.tag));
  parsed.context = { ...parsed.context, messages: parsed.context.messages.map(message => {
    if (message.role !== "assistant") return message;
    const content = message.content.filter(part => part.type !== "thinking" || !denied(part._anthropicReplay?.tag));
    return content.length === message.content.length ? message : { ...message, content };
  }) };
  return accepted;
}

export function ownsWholeReplay(parsed: OcxParsedRequest, adapterName: string, accepted: ReadonlySet<string> | undefined): boolean {
  return adapterName === "anthropic" && (!!parsed._providerPersistent || !!accepted?.size)
    && parsed.context.messages.every(m => m.role !== "assistant"
      || m.content.every(p => p.type !== "thinking" || accepted?.has(p._anthropicReplay?.tag ?? "")));
}
