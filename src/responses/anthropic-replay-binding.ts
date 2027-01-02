import { createHash, createHmac } from "node:crypto";
import { resolveProviderHeaders } from "../providers/provider-header-resolve";
import type { OcxParsedRequest, OcxProviderConfig, OcxReasoningReplayIdentity, OcxReasoningReplayScopeRef } from "../types";
import { MAX_CHECKPOINT_RECEIPTS, type ReasoningEnvelope } from "./reasoning-envelope";
import { durableReplayCredentialIdentity, processLocalIdentity, reasoningReplayCredentialIdentity, replayIdentityKey, tupleForIdentity, tupleForServingIdentity } from "./reasoning-replay-cache";
import { thoughtSignatureReplaySalt } from "./thought-signature-replay";

export function anthropicEnvelopeFingerprint(envelope: ReasoningEnvelope, visibleText = ""): string {
  const hash = createHash("sha256");
  const add = (value?: string) => {
    if (value === undefined) hash.update("-");
    else hash.update(String(Buffer.byteLength(value))).update(":").update(value);
  };
  add(envelope.sig);
  add(envelope.txt ?? visibleText);
  add(envelope.aft);
  add(envelope.upd);
  add(String(envelope.checks?.length ?? 0));
  for (const proof of envelope.checks ?? []) add(proof);
  for (const red of envelope.red ?? []) add(red);
  return hash.digest("hex");
}

/** The local fallback can only validate within this process. Never serialize the identity. */
export function anthropicReplayTag(scope: OcxReasoningReplayScopeRef | undefined, fingerprint: string): string | undefined {
  if (scope?.current?.adapterName !== "anthropic" || !scope.clientThreadId?.trim()) return;
  const durable = tupleForServingIdentity(scope.current);
  const route = durable ?? tupleForIdentity(scope.current);
  if (!route) return;
  const key = durable ? thoughtSignatureReplaySalt() : replayIdentityKey;
  if (!key) return;
  return createHmac("sha256", key).update("anthropic-replay-v1\0")
    .update(JSON.stringify([scope.clientPrincipalId, scope.clientThreadId, route, fingerprint])).digest("hex");
}

const pendingChecks = new WeakMap<OcxReasoningReplayScopeRef, Set<string>>();

export function bindPendingCheck(scope: OcxReasoningReplayScopeRef | undefined, proof: string): boolean {
  if (!scope) return false;
  const entries = pendingChecks.get(scope) ?? new Set<string>();
  if (entries.size >= MAX_CHECKPOINT_RECEIPTS && !entries.has(proof)) return false;
  entries.add(proof);
  pendingChecks.set(scope, entries);
  return true;
}

export function takePendingChecks(scope: OcxReasoningReplayScopeRef): string[] | undefined {
  const entries = pendingChecks.get(scope);
  if (!entries) return;
  pendingChecks.delete(scope);
  return [...entries];
}

export function holdsManagedHistory(parsed: OcxParsedRequest): boolean {
  return parsed._providerPersistent !== undefined || parsed._preserveAssistantOrder === true
    || parsed.context.messages.some(message => message.role === "assistant"
      && message.content.some(part => part.type === "thinking" && !!part._anthropicReplay?.checks?.length));
}

type AnthropicTransport = Pick<OcxProviderConfig, "authMode" | "apiKeyTransport" | "headers">;

/** A Messages gateway can select a workspace through any configured header. */
function anthropicTransport(provider: AnthropicTransport) {
  const kind = provider.authMode === "oauth" ? "oauth" : "key";
  const bearer = kind === "key" && provider.apiKeyTransport === "bearer";
  const headers = Object.entries(resolveProviderHeaders(provider.headers))
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { kind, bearer, headers } as const;
}

export function anthropicReplayTransportIdentity(provider: AnthropicTransport): string {
  return processLocalIdentity("anthropic-transport", JSON.stringify(anthropicTransport(provider)));
}

export function bindAnthropicReplayHeaders(
  identity: OcxReasoningReplayIdentity,
  provider: AnthropicTransport,
  salt: Buffer | undefined,
): OcxReasoningReplayIdentity {
  if (!provider.headers && provider.apiKeyTransport !== "bearer") return identity;
  const { kind, bearer, headers } = anthropicTransport(provider);
  if (!headers.length && !bearer) return identity;
  const bind = (credential: string) => JSON.stringify(["anthropic-route-v1", credential, bearer, headers]);
  const durable = identity.credentialDurableIdentity;
  return {
    ...identity,
    credentialIdentity: reasoningReplayCredentialIdentity(kind, bind(identity.credentialIdentity))!,
    credentialDurableIdentity: durable && durableReplayCredentialIdentity(kind, bind(durable), undefined, salt),
  };
}
