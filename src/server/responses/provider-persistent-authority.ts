import { createHash } from "node:crypto";
import { isKeychainReference, passiveKeychainGeneration, resolveProviderApiKeyPassively } from "../../providers/api-key-resolve";
import { anthropicRoutingFor } from "../../oauth/anthropic-routing";
import { anthropicPhysicalSendOwnershipIsCurrent, type AnthropicPhysicalSendOwnership } from "../../oauth/anthropic-send-ownership";
import { oauthCredentialSlot } from "../../oauth/credential-siblings";
import { credentialGeneration, peekAuthStore, sameAutomaticSelectionLine, type AuthStore } from "../../oauth/store";
import { oauthLoginIncarnation } from "../../oauth/refresh-outcomes";
import type { OAuthAccountSelection } from "../../oauth/types";
import type { OAuthAccessSnapshot } from "../../oauth";
import { persistentAuth, persistentDestinationKey, persistentWire } from "../../config/provider-persistent";
import { resolveAnthropicMessagesUrl } from "../../adapters/anthropic";
import type { OcxParsedRequest, OcxProviderConfig, OcxProviderContinuationOwner } from "../../types";
import type { RequestLogContext } from "../request-log";
import { historyHash } from "./provider-persistent-history";

/** Keyed digests only. No credential, closure or token snapshot enters the turn map. */
export interface PersistentDispatch {
  stamp: { identity: string; selection?: OAuthAccountSelection; account?: string };
  current(): boolean;
  accepts(previous: PersistentDispatch["stamp"]): boolean;
}

export function carriesOnlySelectedKey(provider: OcxProviderConfig, kind: "oauth" | "api-key" | undefined, key: string | undefined, headers: Headers | undefined): boolean {
  if (!headers) return false;
  const messages = provider.adapter === "anthropic";
  const other = (...names: string[]) => names.some(name => headers.has(name));
  if (provider.adapter === "google") {
    if (kind === "api-key") return !!key && headers.get("x-goog-api-key") === key.trim() && !other("authorization", "x-api-key");
    if (headers.get("x-goog-api-key")) return false;
  }
  // A keyless local server must not receive a credential that a configured header adds.
  if (!key) return !messages && kind === "api-key" && !other("authorization", "x-api-key");
  return kind === "oauth" || provider.apiKeyTransport === "bearer" || !messages
    ? headers.get("authorization") === "Bearer " + key && !other("x-api-key")
    : headers.get("x-api-key") === key && !other("authorization");
}

interface ManagedSend {
  refuse(reason: string): never;
  prepareSend(parsed: OcxParsedRequest, body: unknown, log: RequestLogContext, grant: PersistentDispatch | undefined,
    sent: { url: string; provider: OcxProviderConfig }): () => void;
}
type SelectedCredential = { kind: "oauth"; snapshot: OAuthAccessSnapshot; selection: OAuthAccountSelection } | { kind: "api-key"; provider: OcxProviderConfig };

/** The policy layer can run this twice for one dispatch, so one guard books exactly one call. */
export function persistentSendGuard(turn: ManagedSend, args: {
  provider: OcxProviderConfig; saved: () => OcxProviderConfig | undefined; binding: SelectedCredential | undefined;
  owner?: () => AnthropicPhysicalSendOwnership | null; pool?: { enabled: boolean; reset: number };
  parsed: OcxParsedRequest; body: unknown; log: RequestLogContext; unchanged: () => boolean;
}) {
  const { provider, binding, pool } = args;
  let commit: (() => void) | undefined;
  const grant = (): PersistentDispatch | undefined => {
    if (!binding) return;
    if (binding.kind === "api-key") return persistentKeyDispatch(binding.provider) ?? persistentKeylessDispatch(binding.provider, args.saved);
    if (!args.owner) return persistentLoginDispatch(binding.snapshot, binding.selection);
    const owner = args.owner();
    return owner && pool ? persistentOAuthDispatch(owner, binding.selection, pool.enabled, pool.reset) : undefined;
  };
  return {
    verify(url: string, matches: boolean) {
      if (!matches || !args.unchanged() || provider.adapter === "anthropic" && resolveAnthropicMessagesUrl(provider) !== url) {
        turn.refuse("destination or credential changed before dispatch");
      }
      commit ??= turn.prepareSend(args.parsed, args.body, args.log, grant(), { url, provider });
    },
    commit: () => commit?.(),
  };
}

function persistentKeyDispatch(provider: OcxProviderConfig): PersistentDispatch | undefined {
  const reference = provider._apiKeyAttempt?.reference;
  const key = provider.apiKey;
  if (!reference || !key) return;
  const keychain = isKeychainReference(reference);
  const generation = keychain ? passiveKeychainGeneration(reference, key) : null;
  if (generation === undefined) return;
  const identity = historyHash(["key", provider._apiKeyAttempt?.entryId, reference, generation, key]);
  return {
    stamp: { identity },
    current: () => keychain ? passiveKeychainGeneration(reference, key) === generation
      : resolveProviderApiKeyPassively(reference) === key,
    accepts: previous => previous.identity === identity,
  };
}

function persistentOAuthDispatch(owner: AnthropicPhysicalSendOwnership, selected: OAuthAccountSelection,
  pooled: boolean, reset: number): PersistentDispatch {
  const { provider, accountId, credentialKey, accountIncarnation, quotaEpoch } = owner;
  const identity = historyHash(["oauth", provider, accountId, credentialKey, accountIncarnation, quotaEpoch, reset, pooled]);
  const selection = { accountId: historyHash(selected.accountId), revision: selected.revision };
  const matches = (left: OAuthAccountSelection, right: OAuthAccountSelection) =>
    (left.revision === right.revision && left.accountId === right.accountId)
    || (pooled && sameAutomaticSelectionLine(provider, left, right));
  return {
    stamp: { identity, selection },
    accepts: previous => previous.identity === identity && !!previous.selection && matches(previous.selection, selection),
    current() {
      // Passive on purpose. A stream observer must not refresh, select or repair anything.
      const store = peekAuthStore();
      const set = store[provider];
      const row = set?.accounts.find(entry => entry.id === accountId);
      return !!set && !!row && !row.paused && !row.needsReauth && row.credential.expires > Date.now()
        && matches(selected, { accountId: set.activeAccountId, revision: set.selectionRevision })
        && anthropicRoutingFor(provider).captureAnthropicManualSelectionGeneration() === reset
        && anthropicPhysicalSendOwnershipIsCurrent(owner, store);
    },
  };
}

function persistentLoginDispatch(snapshot: OAuthAccessSnapshot, selected: OAuthAccountSelection): PersistentDispatch | undefined {
  const slot = oauthCredentialSlot(snapshot.provider);
  const find = (store: AuthStore) => store[slot]?.accounts.find(row => row.id === snapshot.accountId);
  const row = find(peekAuthStore());
  if (!row || row.paused || row.needsReauth || credentialGeneration(row.credential) !== snapshot.generation) return;
  const login = oauthLoginIncarnation(row);
  const identity = historyHash(["login", snapshot.provider, snapshot.accountId, login, snapshot.projectId, snapshot.apiBaseUrl]);
  const selection = { accountId: historyHash(selected.accountId), revision: selected.revision };
  return {
    stamp: { identity, selection, account: historyHash(snapshot.accountId) },
    accepts: previous => previous.identity === identity && !!previous.selection
      && sameAutomaticSelectionLine(slot, previous.selection, selection),
    current() {
      // No expiry check, because another request may be refreshing this token right now.
      const store = peekAuthStore();
      const set = store[slot];
      const live = find(store);
      return !!set && !!live && !live.paused && !live.needsReauth && oauthLoginIncarnation(live) === login
        && sameAutomaticSelectionLine(slot, selected, { accountId: set.activeAccountId, revision: set.selectionRevision });
    },
  };
}

export function persistentLoginAccount(provider: string, stamp: PersistentDispatch["stamp"] | undefined): string | undefined {
  if (!stamp?.account || !stamp.selection) return;
  const slot = oauthCredentialSlot(provider);
  const set = peekAuthStore()[slot];
  if (!set || !sameAutomaticSelectionLine(slot, stamp.selection,
    { accountId: historyHash(set.activeAccountId), revision: set.selectionRevision })) return;
  return set.accounts.find(row => historyHash(row.id) === stamp.account)?.id;
}

export function persistentLoginRotated(snapshot: OAuthAccessSnapshot, selected: OAuthAccountSelection): boolean {
  const slot = oauthCredentialSlot(snapshot.provider);
  const set = peekAuthStore()[slot];
  const row = set?.accounts.find(account => account.id === snapshot.accountId);
  return !!set && !!row && !row.paused && !row.needsReauth
    && (row.credential.expires <= Date.now() || credentialGeneration(row.credential) !== snapshot.generation)
    && sameAutomaticSelectionLine(slot, selected, { accountId: set.activeAccountId, revision: set.selectionRevision });
}

export function persistentKeylessOwner(providerName: string, provider: OcxProviderConfig, modelId: string): OcxProviderContinuationOwner | undefined {
  const destination = persistentAuth(provider) === "none" ? persistentDestinationKey(provider) : undefined;
  const adapterName = persistentWire(provider, modelId, providerName);
  if (!destination || !adapterName) return;
  const digest = createHash("sha256").update(destination).digest("hex");
  return { version: 1, providerName, providerDestinationIdentity: "destination:" + digest, adapterName, modelId,
    credentialIdentity: "key:" + digest };
}

function persistentKeylessDispatch(provider: OcxProviderConfig, configured: () => OcxProviderConfig | undefined): PersistentDispatch | undefined {
  if (provider._apiKeyAttempt?.reference || persistentAuth(provider) !== "none") return;
  const destination = persistentDestinationKey(provider);
  const saved = persistentDestinationKey(configured());
  if (!destination || !saved) return;
  const identity = historyHash(["none", destination]);
  return {
    stamp: { identity },
    accepts: previous => previous.identity === identity,
    current: () => {
      const row = configured();
      return !!row && !row.disabled && persistentDestinationKey(row) === saved;
    },
  };
}
