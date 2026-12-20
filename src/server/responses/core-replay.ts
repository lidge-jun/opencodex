import { bindAnthropicRejectionPolicy } from "../../adapters/anthropic-rejection-memo";
import { decodeCompactionSummary, isCompactionItemType } from "../../responses/compaction";
import { decodeReasoningEnvelope, isReasoningDisplayCopy, OCX_REASONING_PREFIX } from "../../responses/reasoning-envelope";
import {
  getReasoningReplayOpaqueBlobRejection,
  reasoningCiphertextFingerprint,
  rememberReasoningDisplayCopyForSend,
  wasReasoningDisplayCopyStrippedForSend,
} from "../../responses/reasoning-replay-cache";
import type {
  OcxProviderContinuationOwner,
  OcxProviderContinuationState,
  OcxParsedRequest,
  OcxProviderConfig,
  OcxReasoningReplayIdentity,
  AdapterEvent,
} from "../../types";
import {
  isValidProviderContinuationOwner,
  sameProviderContinuationOwner,
  providerContinuationOwnerFromReplayIdentity,
  providerContinuationRouteScope,
} from "../../responses/provider-continuation";
import {
  reasoningReplayDestinationIdentity,
  reasoningReplayOAuthCredentialIdentity,
  durableReplayCredentialIdentity,
  reasoningReplayCodexCredentialIdentity,
  reasoningReplayKeyCredentialIdentity,
  durableReplayDestinationIdentity,
  nativeReasoningTag,
  nativeReasoningTagMatches,
  type NativeReasoningOwner,
  bindReasoningReplayScope,
  reasoningReplayServingIdentityChanged,
  reasoningReplayServingIdentityChange,
  reasoningReplayItemStoreChanged,
  reasoningReplayOpaqueBlobRejectionMemoized,
} from "../../responses/reasoning-replay-cache";
import type { OAuthAccessSnapshot } from "../../oauth";
import type { CodexAuthContext } from "../../codex/auth-context";
import { thoughtSignatureReplaySalt } from "../../responses/thought-signature-replay";
import { randomUUID } from "node:crypto";
import { requiresPlaintextReasoningReplay } from "../../adapters/openai-responses/passthrough";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";

/**
 * Adapters whose continuation state must survive Codex's store:false requests.
 */
export function adapterNeedsForcedContinuation(name: string): boolean {
  return name === "kiro" || name === "cursor";
}

/** Adapters opting into restricted store:false replay for pending client function calls. */
export function adapterNeedsToolCallContinuation(name: string): boolean {
  return name === "qoder";
}


export type ContinuationOwnerRead =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "valid"; owner: OcxProviderContinuationOwner };


export function readProviderContinuationOwner(
  state: OcxProviderContinuationState | undefined,
): ContinuationOwnerRead {
  if (!state || state.__ocxOwner === undefined) return { kind: "missing" };
  const owner = state.__ocxOwner;
  if (!isValidProviderContinuationOwner(owner)) return { kind: "invalid" };
  return { kind: "valid", owner: { ...owner } };
}


export function providerContinuationPayload(
  state: OcxProviderContinuationState | undefined,
): OcxProviderContinuationState | undefined {
  if (!state) return undefined;
  const cloned = structuredClone(state);
  delete cloned.__ocxOwner;
  return Object.keys(cloned).length > 0 ? cloned : undefined;
}


export function bindProviderContinuationForRoute(
  parsed: OcxParsedRequest,
  currentOwner: OcxProviderContinuationOwner | undefined,
): void {
  const candidate = parsed._providerContinuationCandidate;
  const storedOwner = readProviderContinuationOwner(candidate);
  const mayRestore = storedOwner.kind === "valid"
    && !!currentOwner
    && sameProviderContinuationOwner(storedOwner.owner, currentOwner);
  const restored = mayRestore ? providerContinuationPayload(candidate) : undefined;
  if (restored) parsed._providerContinuation = restored;
  else delete parsed._providerContinuation;
  const cursorConversationId = restored?.cursor?.conversationId;
  if (cursorConversationId) parsed._cursorConversationId = cursorConversationId;
  else delete parsed._cursorConversationId;
  if (currentOwner) parsed._providerContinuationOwner = { ...currentOwner };
  else delete parsed._providerContinuationOwner;
}


export function providerContinuationDestinationIdentity(
  parsed: OcxParsedRequest,
  provider: OcxProviderConfig,
): string | undefined {
  const kiroContext = parsed._kiroAuthContext;
  return reasoningReplayDestinationIdentity(JSON.stringify([
    provider.baseUrl.trim().replace(/\/+$/, ""),
    provider.responsesPath ?? "",
    kiroContext?.profileArn ?? "",
    kiroContext?.apiRegion ?? "",
    kiroContext?.ssoRegion ?? "",
  ]));
}


export function bindRouteReasoningReplayScope(args: {
  parsed: OcxParsedRequest;
  providerName: string;
  provider: OcxProviderConfig;
  adapterName: string;
  oauthCredentialSnapshot?: Pick<OAuthAccessSnapshot, "accountId" | "generation">;
  codexAuthContext?: CodexAuthContext;
  forwardHeaders?: Headers;
}): void {
  const { parsed, providerName, provider, adapterName } = args;
  const replayIdentity = routeReasoningReplayIdentity({
    ...args,
    modelId: parsed.modelId,
  });
  const owner = nativeReasoningOwnerForRoute(args);
  if (owner) parsed._nativeReasoningBoundOwner = owner;
  else delete parsed._nativeReasoningBoundOwner;
  if (parsed._nativeReasoningReplay?.size) {
    const rejected = new Set<string>();
    for (const [blob, tag] of parsed._nativeReasoningReplay) {
      if (!nativeReasoningTagMatches(nativeReasoningTag(owner, blob), tag)) {
        rejected.add(blob);
      }
    }
    if (rejected.size) stripNativeReasoningBlobs(parsed, blob => rejected.has(blob));
  }
  const continuationDestinationIdentity = providerContinuationDestinationIdentity(parsed, provider);
  const continuationOwner = providerContinuationOwnerFromReplayIdentity(
    replayIdentity && continuationDestinationIdentity
      ? { ...replayIdentity, providerDestinationIdentity: continuationDestinationIdentity }
      : undefined,
  );
  if (adapterName === "cursor") {
    // The final route owner is authoritative for Cursor and supersedes the account-derived
    // seed assigned before route binding. A Cursor conversation must be scoped to the exact
    // provider/destination/adapter/model/credential that serves it.
    if (continuationOwner) parsed._cursorIdentityScope = providerContinuationRouteScope(continuationOwner);
    else if (!parsed._cursorIdentityScope?.startsWith("cursor-unowned:")) {
      // Prevent the adapter's token-only fallback from recreating a provider-private id after the
      // route owner failed closed. The sentinel is per parsed request and contains no credential.
      parsed._cursorIdentityScope = `cursor-unowned:${randomUUID()}`;
    }
  }
  bindReasoningReplayScope(
    parsed._reasoningReplayScope,
    replayIdentity,
  );
  // Keep this sticky for the whole outbound request: a later auth/key rebind may compare equal
  // after the first mismatch, but it cannot make history minted by the prior route decodable.
  const identityChange = reasoningReplayServingIdentityChange(parsed._reasoningReplayScope);
  if (identityChange) {
    // Reasoning retention does not establish portability of native compacted history.
    parsed._stripNativeCompactionEncryptedContent = true;
    const retention = parsed._nativeReasoningRetention;
    const mayRetainReasoning = isCanonicalOpenAiForwardProvider(provider)
      && !identityChange.providerChanged
      && !identityChange.destinationChanged
      && !identityChange.adapterChanged
      && (!identityChange.modelChanged || retention?.modelSwitch === true)
      && (!identityChange.credentialChanged || retention?.accountSwitch === true);
    if (!mayRetainReasoning) parsed._stripReasoningEncryptedContent = true;
    else if (parsed._stripReasoningEncryptedContent !== true) parsed._nativeReasoningRetainedAcrossRoute = true;
    // Only a different destination or credential makes the replayed item ids unresolvable; a
    // model change on the same store keeps them.
    if (reasoningReplayItemStoreChanged(parsed._reasoningReplayScope)) {
      parsed._dropForeignReasoningItemIds = true;
    }
  }
  const rejectionMemo = getReasoningReplayOpaqueBlobRejection(parsed._reasoningReplayScope);
  bindAnthropicRejectionPolicy(parsed, adapterName === "anthropic" ? rejectionMemo : undefined);
  if (adapterName !== "anthropic" && rejectionMemo?.mode === "selective") {
    // Only the vetoed-refusal memo is selective on this route (#9701): leave out exactly the
    // ciphertext this serving identity refused, and keep reasoning it minted later.
    const refused = rejectionMemo.fingerprints;
    stripNativeReasoningBlobs(parsed, blob => refused.has(reasoningCiphertextFingerprint(blob)));
  } else if (reasoningReplayOpaqueBlobRejectionMemoized(parsed._reasoningReplayScope)) {
    if (adapterName !== "anthropic" || rejectionMemo?.mode !== "selective") parsed._stripReasoningEncryptedContent = true;
    parsed._stripNativeCompactionEncryptedContent = true;
    parsed._dropForeignReasoningItemIds = true;
  }
  // Stripping is authoritative: nothing retained remains to be refused.
  if (parsed._stripReasoningEncryptedContent === true) delete parsed._nativeReasoningRetainedAcrossRoute;
  bindProviderContinuationForRoute(parsed, continuationOwner);
}

export const COMPACT_CONTEXT_UNAVAILABLE_MESSAGE = "No readable conversation history remains after omitting reasoning this destination cannot decrypt. Resume this conversation on the original provider or start from a readable summary.";

/** Raised when applying a rejection memo leaves no readable continuation for compact. */
export class NativeCompactContextUnavailableError extends Error {
  constructor() {
    super(COMPACT_CONTEXT_UNAVAILABLE_MESSAGE);
    this.name = "NativeCompactContextUnavailableError";
  }
}

const COMPACT_CONTROL_INPUT_TYPES = new Set([
  "additional_tools",
  "compaction_trigger",
  "configuration_update",
]);

const nonBlankString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** Whether a message item carries content the destination can actually read. */
function messageHasUsableContent(content: unknown): boolean {
  if (nonBlankString(content)) return true;
  if (!Array.isArray(content)) return false;
  return content.some(part => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return false;
    const record = part as Record<string, unknown>;
    switch (record.type) {
      case "text":
      case "input_text":
      case "output_text":
        return nonBlankString(record.text);
      case "refusal":
        return nonBlankString(record.refusal);
      case "input_image":
        return nonBlankString(record.image_url) || nonBlankString(record.file_id);
      case "input_video":
        return nonBlankString(record.video_url) || nonBlankString(record.file_id);
      case "input_video_reference":
        return nonBlankString(record.file_id);
      case "input_audio":
        return nonBlankString(record.audio_url);
      case "input_file":
        return nonBlankString(record.file_id) || nonBlankString(record.filename) || nonBlankString(record.file_data);
      default:
        return false;
    }
  });
}

/**
 * Whether any input item remains readable after destination projection and compact replay memo
 * handling. Both compact paths supply the resolved destination's policy rather than the raw input
 * shape: reasoning fields that destination strips or blanks never count, and a compaction checkpoint
 * counts only when it projects to readable summary text (`ocx1:`/retained decoding) or stays a
 * native blob this destination decodes. An opaque checkpoint that projection turns into
 * `OPAQUE_COMPACTION_NOTE` is not readable history. Control items never count as history.
 */
export function compactReplayBodyHasReadableContinuation(
  body: unknown,
  options: {
    stripReasoningCiphertext?: boolean;
    ignoreReasoningContent?: boolean;
    ignoreReasoningItems?: boolean;
    destinationDecodesNativeCompactionBlob?: boolean;
    stripNativeCompactionEncryptedContent?: boolean;
  } = {},
): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const input = (body as { input?: unknown }).input;
  if (typeof input === "string") return input.trim().length > 0;
  if (!Array.isArray(input)) return false;
  const hasText = (parts: unknown): boolean => Array.isArray(parts) && parts.some(part =>
    !!part && typeof part === "object" && !Array.isArray(part)
    && typeof (part as { text?: unknown }).text === "string"
    && (part as { text: string }).text.trim().length > 0);
  return input.some(item => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    const type = typeof record.type === "string"
      ? record.type : typeof record.role === "string" ? "message" : undefined;
    if (!type || COMPACT_CONTROL_INPUT_TYPES.has(type)) return false;
    if (isCompactionItemType(type)) {
      const encrypted = nonBlankString(record.encrypted_content) ? record.encrypted_content : undefined;
      if (!encrypted) return false;
      // A proxy-owned checkpoint counts only when it decodes to readable text; an empty envelope
      // would be projected as the opaque notice, so it never falls through to the native allowance.
      const decoded = decodeCompactionSummary(encrypted);
      if (decoded !== null) return decoded.trim().length > 0;
      return options.destinationDecodesNativeCompactionBlob === true
        && options.stripNativeCompactionEncryptedContent !== true;
    }
    if (type === "message") return messageHasUsableContent(record.content);
    if (type !== "reasoning") return true;
    if (options.ignoreReasoningItems) return false;
    const envelope = typeof record.encrypted_content === "string"
      ? decodeReasoningEnvelope(record.encrypted_content) : null;
    // A bridge display copy restores the raw reasoning text to the raw channel, which the
    // serializer blanks on a destination that does not preserve it. A selective memo may
    // already have removed the envelope and its item id during route binding.
    const displayOnlySummary = isReasoningDisplayCopy(record, envelope)
      || wasReasoningDisplayCopyStrippedForSend(record);
    const readableSummary = hasText(record.summary) && !(options.ignoreReasoningContent && displayOnlySummary);
    return (!options.stripReasoningCiphertext
        && typeof record.encrypted_content === "string" && record.encrypted_content.length > 0
        && !record.encrypted_content.startsWith(OCX_REASONING_PREFIX)
        && !(options.ignoreReasoningContent && displayOnlySummary))
      || readableSummary
      || (!options.ignoreReasoningContent && hasText(record.content));
  });
}

/**
 * Whether this compact attempt actually applies a rejection memo to its history. Selective
 * memos rewrite matching reasoning items during route binding; blanket memos set strip flags
 * that remove every reasoning ciphertext and foreign item id during serialization.
 */
export function compactReplayRejectionMemoApplied(args: {
  beforeInput: unknown[] | undefined;
  afterBody: unknown;
  scope: OcxParsedRequest["_reasoningReplayScope"];
}): boolean {
  const input = (args.afterBody as { input?: unknown } | undefined)?.input;
  const selectiveRejected = args.beforeInput !== undefined && Array.isArray(input)
    && args.beforeInput.some((item, index) => input[index] !== item);
  if (selectiveRejected) return true;
  if (getReasoningReplayOpaqueBlobRejection(args.scope)?.mode !== "blanket") return false;
  return args.beforeInput?.some(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    if (record.type !== "reasoning") return false;
    return (typeof record.encrypted_content === "string" && record.encrypted_content.length > 0)
      || typeof record.id === "string";
  }) === true;
}

/**
 * One native compact send rebuilds from the initial sanitized body, binds the final serving
 * route, and applies the existing rejection memo reader before serialization. The parsed copy
 * keeps per-attempt flags and body copies from leaking across key/account rotation.
 */
export function applyNativeCompactReasoningReplay(args: {
  replayParsed: OcxParsedRequest | undefined;
  compactBody: { input?: unknown };
  providerName: string;
  provider: OcxProviderConfig;
  adapterName: string;
  codexAuthContext?: CodexAuthContext;
  forwardHeaders?: Headers;
}): { body: Record<string, unknown>; parsed?: OcxParsedRequest; rejectionMemoApplied: boolean } {
  if (!args.replayParsed) return { body: args.compactBody as Record<string, unknown>, rejectionMemoApplied: false };
  const source = args.compactBody as Record<string, unknown>;
  const input = source.input;
  const before = Array.isArray(input) ? input : undefined;
  const body = { ...source, ...(before ? { input: [...before] } : {}) };
  const scope = args.replayParsed._reasoningReplayScope;
  const parsed: OcxParsedRequest = {
    ...args.replayParsed,
    _rawBody: body,
    context: { ...args.replayParsed.context, messages: [] },
    _reasoningReplayScope: scope ? { ...scope } : undefined,
  };
  bindRouteReasoningReplayScope({
    parsed,
    providerName: args.providerName,
    provider: args.provider,
    adapterName: args.adapterName,
    codexAuthContext: args.codexAuthContext,
    forwardHeaders: args.forwardHeaders,
  });
  const rejectionMemoApplied = compactReplayRejectionMemoApplied({
    beforeInput: before,
    afterBody: parsed._rawBody,
    scope: parsed._reasoningReplayScope,
  });
  return { body: parsed._rawBody as Record<string, unknown>, parsed, rejectionMemoApplied };
}

function stripNativeReasoningBlobs(parsed: OcxParsedRequest, rejected: (blob: string) => boolean): void {
  const input = (parsed._rawBody as { input?: unknown } | undefined)?.input;
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) {
      const item = input[i];
      if (item && typeof item === "object" && item.type === "reasoning" && typeof item.encrypted_content === "string"
        && rejected(item.encrypted_content)) {
        // Expansion owns the array but shares prefix items with resident response history.
        // Filter this send without changing what a later continuation can replay.
        const copy = { ...item };
        if (isReasoningDisplayCopy(item, decodeReasoningEnvelope(item.encrypted_content))) {
          rememberReasoningDisplayCopyForSend(copy);
        }
        delete copy.encrypted_content;
        delete copy.id;
        input[i] = copy;
      }
    }
  }
  for (const message of parsed.context.messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "thinking" || typeof part.signature !== "string") continue;
      try {
        const item: unknown = JSON.parse(part.signature);
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const reasoning = item as Record<string, unknown>;
        if (reasoning.type !== "reasoning" || typeof reasoning.encrypted_content !== "string"
          || !rejected(reasoning.encrypted_content)) continue;
        delete reasoning.encrypted_content;
        delete reasoning.id;
        part.signature = JSON.stringify(reasoning);
        delete part.itemId;
      } catch { /* A provider signature is not the parser's JSON carrier. */ }
    }
  }
}

export function nativeReasoningOwnerForRoute(args: {
  provider: OcxProviderConfig;
  oauthCredentialSnapshot?: Pick<OAuthAccessSnapshot, "accountId" | "generation">;
  codexAuthContext?: CodexAuthContext;
}): NativeReasoningOwner | undefined {
  const { provider } = args;
  const salt = thoughtSignatureReplaySalt();
  if (!salt || salt.length < 16) return undefined;
  const destination = durableReplayDestinationIdentity(JSON.stringify([
    provider.baseUrl.trim().replace(/\/+$/, ""), provider.responsesPath ?? "",
  ]));
  let credential: string | undefined;
  if (provider.authMode === "oauth") {
    const snapshot = args.oauthCredentialSnapshot;
    if (snapshot?.accountId && snapshot.generation !== undefined) credential = durableReplayCredentialIdentity(
      "oauth", `${snapshot.accountId}\0${snapshot.generation}`, provider.headers, salt,
    );
  } else if (provider.authMode === "forward") {
    const context = args.codexAuthContext;
    if (context && (context.kind === "pool" || context.kind === "main-pool")
      && context.accountId && context.writerGeneration !== undefined
      && (context.kind !== "pool" || context.generation !== undefined)) {
      credential = durableReplayCredentialIdentity("codex", JSON.stringify([
        context.accountId, context.kind === "pool" ? context.generation : null, context.writerGeneration,
      ]), provider.headers, salt);
    }
  } else if (provider.authMode !== "local") {
    credential = durableReplayCredentialIdentity("key", nonEmptyProviderApiKey(provider), provider.headers, salt);
  }
  return destination && credential ? { destination, credential } : undefined;
}


function routeReasoningReplayIdentity(args: {
  providerName: string;
  provider: OcxProviderConfig;
  adapterName: string;
  modelId: string;
  oauthCredentialSnapshot?: Pick<OAuthAccessSnapshot, "accountId" | "generation">;
  codexAuthContext?: CodexAuthContext;
  forwardHeaders?: Headers;
}): OcxReasoningReplayIdentity | undefined {
  const { providerName, provider, adapterName, modelId } = args;
  let credentialIdentity: string | undefined;
  let credentialDurableIdentity: string | undefined;
  const durableSalt = thoughtSignatureReplaySalt();
  if (provider.authMode === "oauth") {
    credentialIdentity = reasoningReplayOAuthCredentialIdentity(
      args.oauthCredentialSnapshot,
      provider.headers,
    );
    // The persisted account-slot id survives token refresh and restarts; the rotating
    // generation deliberately does NOT participate (#1926 design: rotation-safe).
    credentialDurableIdentity = durableReplayCredentialIdentity(
      "oauth",
      args.oauthCredentialSnapshot?.accountId,
      provider.headers,
      durableSalt,
    );
  } else if (provider.authMode === "forward") {
    const poolContext = args.codexAuthContext?.kind === "pool"
      || args.codexAuthContext?.kind === "main-pool"
      ? args.codexAuthContext
      : undefined;
    credentialIdentity = reasoningReplayCodexCredentialIdentity({
      authorization: poolContext
        ? `Bearer ${poolContext.accessToken}`
        : args.forwardHeaders?.get("authorization"),
      chatgptAccountId: poolContext?.chatgptAccountId
        ?? args.forwardHeaders?.get("chatgpt-account-id"),
      accountId: poolContext?.accountId,
      credentialGeneration: poolContext?.kind === "pool"
        ? poolContext.generation
        : undefined,
      writerGeneration: poolContext?.writerGeneration,
      headers: provider.headers,
    });
    // Durable identity requires a STABLE, TRUSTED account handle. Pool context comes from
    // our own account store; a client-supplied chatgpt-account-id header is attacker
    // -influenceable bucket selection and a bearer alone is rotating material — both are
    // refused, so direct-forward turns get no durable scope (fail closed; the in-process
    // cache still covers same-process replay).
    const codexDurableHandle = poolContext?.accountId
      ?? poolContext?.chatgptAccountId
      ?? undefined;
    credentialDurableIdentity = durableReplayCredentialIdentity(
      "codex",
      codexDurableHandle ?? undefined,
      provider.headers,
      durableSalt,
    );
  } else if (provider.authMode !== "local") {
    credentialIdentity = reasoningReplayKeyCredentialIdentity(provider);
    credentialDurableIdentity = durableReplayCredentialIdentity(
      "key",
      nonEmptyProviderApiKey(provider),
      provider.headers,
      durableSalt,
    );
  }
  const providerDestinationIdentity = reasoningReplayDestinationIdentity(provider.baseUrl);
  return credentialIdentity && providerDestinationIdentity
    ? {
        providerName,
        providerDestinationIdentity,
        providerDestinationDurableIdentity: durableReplayDestinationIdentity(provider.baseUrl),
        adapterName,
        modelId,
        credentialIdentity,
        ...(credentialDurableIdentity ? { credentialDurableIdentity } : {}),
      }
    : undefined;
}


/**
 * Whether this exact route cannot satisfy its documented plaintext reasoning replay contract.
 *
 * A generic plaintext-preserving gateway is not made ineligible. Unknown serving provenance also
 * stays eligible; only a proven route mismatch may suppress a combo candidate.
 */
export function mandatoryResponsesReasoningReplayUnavailable(args: {
  body: unknown;
  clientThreadId: string | undefined;
  clientPrincipalId?: string;
  providerName: string;
  provider: OcxProviderConfig;
  adapterName: string;
  modelId: string;
}): boolean {
  const { body, clientThreadId, provider, adapterName } = args;
  if (
    adapterName !== "openai-responses"
    || !requiresPlaintextReasoningReplay(provider)
    || !clientThreadId
    || !requestCarriesTools(body)
    || !hasOpaqueOnlyReasoningItem(body)
  ) return false;

  const current = routeReasoningReplayIdentity(args);
  return reasoningReplayServingIdentityChanged({ clientThreadId, clientPrincipalId: args.clientPrincipalId, current });
}


function requestCarriesTools(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  return Array.isArray((body as { tools?: unknown }).tools)
    && (body as { tools: unknown[] }).tools.length > 0;
}


function hasOpaqueOnlyReasoningItem(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const input = (body as { input?: unknown }).input;
  if (!Array.isArray(input)) return false;
  return input.some(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const reasoning = item as Record<string, unknown>;
    if (reasoning.type !== "reasoning" || typeof reasoning.encrypted_content !== "string") return false;
    const content = reasoning.content;
    const hasPlaintext = Array.isArray(content) && content.some(part =>
      !!part && typeof part === "object" && !Array.isArray(part)
      && (part as Record<string, unknown>).type === "reasoning_text"
      && typeof (part as Record<string, unknown>).text === "string"
      && ((part as Record<string, unknown>).text as string).length > 0
    );
    return !hasPlaintext;
  });
}


export function adapterResponseReachedServingTerminal(
  events: readonly AdapterEvent[],
  response: Readonly<Record<string, unknown>>,
): boolean {
  return (response.status === "completed" || response.status === "incomplete")
    && events.some(event => event.type === "done" || event.type === "incomplete");
}


export function nonEmptyProviderApiKey(provider: OcxProviderConfig): string | undefined {
  return typeof provider.apiKey === "string" && provider.apiKey.trim().length > 0
    ? provider.apiKey
    : undefined;
}
