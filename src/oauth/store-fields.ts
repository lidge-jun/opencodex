import { extensions, isFields, type Fields, type OwnedFields } from "../local-credentials/store-document";
import type { AuthStore } from "./store";
import { withUsedTokenPause } from "./used-token-pause";
import type { OAuthCredentials, ProviderAccount, ProviderAccountSet } from "./types";

// Normalizers own these keys, including deliberate omissions (invalid origins,
// stale proofs, cleared pauses, etc.). Never merge the original object wholesale.
// Legacy request bodies and headers are known forbidden credential data.
const tokenFields = {
  prompt: true, headers: true,
  access: true, refresh: true, expires: true, email: true, accountId: true, source: true,
  plan: true, organizationName: true, anthropicIdentity: true, anthropicOrganizationScope: true,
  projectId: true, apiBaseUrl: true, githubCopilotHost: true, kiro: true, muse: true, workbuddy: true, m365: true,
} satisfies OwnedFields<OAuthCredentials> & Record<"prompt" | "headers", true>;
const accountFields = {
  id: true, credential: true, loginId: true, loginOnlyRegistrationId: true, credentialRevision: true, loginOrigin: true, alias: true,
  needsReauth: true, refreshAttentionGeneration: true, paused: true, pauseDetails: true, pauseEvidence: true,
  pauseRevision: true, autoSwitchThresholdOverride: true, priority: true, needsReauthReason: true,
  needsReauthCause: true, addedAt: true, usedTokenPause: true,
} satisfies OwnedFields<ProviderAccount>;
const setFields = {
  activeAccountId: true, selectionRevision: true, priorityRevision: true, manualSelectionRevision: true, accounts: true,
} satisfies OwnedFields<ProviderAccountSet>;

// A provider may add fields inside its credential metadata as well as on
// the token itself. Known routing, proof and secret fields still go through
// the normalizer, even when a sibling extension is present.
const metadataFields = {
  kiro: { profileArn: true, ssoRegion: true, apiRegion: true, clientId: true, clientSecret: true, authType: true },
  muse: { oauthAccessToken: true, userId: true, mintedAt: true, tierName: true },
  workbuddy: { uid: true, domain: true, enterpriseId: true, refreshExpiresAt: true },
  m365: { cookie: true, accountId: true, roster: true },
  anthropicIdentity: { v: true, accountUuid: true, bearerSha256: true, organizationUuid: true },
  anthropicOrganizationScope: { v: true, organizationUuid: true, bearerSha256: true },
} satisfies { [K in keyof OAuthCredentials as NonNullable<OAuthCredentials[K]> extends object ? K : never]-?:
  OwnedFields<NonNullable<OAuthCredentials[K]>> };

interface TokenExtensions {
  fields: Fields;
  roster?: { accountId: string; models: Map<string, Fields> };
}

function tokenExtensions(value: unknown, credential: OAuthCredentials): TokenExtensions {
  const fields = extensions(value, tokenFields);
  if (isFields(value)) {
    for (const [key, owned] of Object.entries(metadataFields)) {
      if (!isFields(value[key])) continue;
      const nested = extensions(value[key], owned);
      if (Object.keys(nested).length) fields[key] = nested;
    }
  }
  // The session normalizer has verified the account and every unique model ID.
  const session = credential.m365;
  if (session?.roster && isFields(value) && isFields(value.m365) && Array.isArray(value.m365.roster)) {
    const raw = value.m365.roster;
    const models = new Map(session.roster.map((model, index) => [model.id, extensions(raw[index], model)]));
    return { fields, roster: { accountId: session.accountId, models } };
  }
  return { fields };
}

function renderToken(credential: OAuthCredentials, prior?: TokenExtensions): Fields {
  const extra = prior?.fields;
  const token: Fields = { ...extra, ...credential };
  if (extra) {
    for (const key of Object.keys(metadataFields)) {
      const nested = extra[key];
      const current = token[key];
      if (isFields(nested) && isFields(current)) token[key] = { ...nested, ...current };
    }
  }
  const session = credential.m365;
  if (session?.roster && prior?.roster && isFields(token.m365)
    && session.accountId.toLowerCase() === prior.roster.accountId.toLowerCase()) {
    const { models } = prior.roster;
    token.m365 = { ...token.m365, roster: session.roster.map(model => ({ ...models.get(model.id), ...model })) };
  }
  return token;
}

interface RowFields {
  index: number;
  extra: Fields;
  token: TokenExtensions;
  pause?: { revision?: string; evidence: Fields };
  proof?: { id: string; fields: Fields };
}

interface Bundle {
  original?: ProviderAccountSet | null;
  opaqueSelection?: Fields;
  removedOpaque?: boolean;
  extra: Fields;
  rows: Map<string, RowFields[]>;
  opaque: { index: number; value: unknown }[];
}

function renderBundle(bundle: Bundle, set?: ProviderAccountSet): Fields | undefined {
  const ids = new Set(set?.accounts.map(account => account.id));
  // A malformed duplicate ID must not copy the last row's private fields over the first.
  const occurrences = new Map<string, number>();
  // Interleave each opaque row before its next surviving original neighbour.
  // Absolute insertion offsets drift as soon as an earlier row is removed.
  const accounts: unknown[] = [];
  let next = 0;
  function appendOpaqueBefore(index: number): void {
    while (next < bundle.opaque.length && bundle.opaque[next].index < index) {
      const { value } = bundle.opaque[next++];
      if (isFields(value) && typeof value.id === "string") {
        if (bundle.rows.has(value.id) && !ids.has(value.id)) continue;
        if (!bundle.rows.has(value.id) && ids.has(value.id)) throw new Error("Unrecognized OAuth account already occupies this slot");
      }
      accounts.push(value);
    }
  }
  for (const account of set?.accounts ?? []) {
    const occurrence = occurrences.get(account.id) ?? 0;
    occurrences.set(account.id, occurrence + 1);
    const prior = bundle.rows.get(account.id)?.[occurrence];
    appendOpaqueBefore(prior?.index ?? Infinity);
    const row: Fields = { ...prior?.extra, ...account, credential: renderToken(account.credential, prior?.token) };
    if (account.pauseEvidence && prior?.pause && prior.pause.revision === account.pauseRevision) {
      row.pauseEvidence = { ...prior.pause.evidence, ...account.pauseEvidence };
    }
    if (account.credentialRevision && prior?.proof?.id === account.credentialRevision.id) {
      row.credentialRevision = { ...prior.proof.fields, ...account.credentialRevision };
    }
    accounts.push(withUsedTokenPause(row as unknown as ProviderAccount));
  }
  appendOpaqueBefore(Infinity);
  if (!set && !accounts.length && !Object.keys(bundle.extra).length) return undefined;
  // A fallback for this reader is not a choice made by the operator.
  // Replacing the set or explicitly selecting an account does own the choice.
  const selection = !set || set === bundle.original ? bundle.opaqueSelection : undefined;
  // Only a removal renders a bundle without a working set. Fence the
  // survivors even if this reader cannot choose the next active account.
  if (!set && !selection && accounts.length) return { ...bundle.extra, selectionRevision: crypto.randomUUID(), accounts };
  return { ...bundle.extra, ...set, ...selection, accounts };
}

/** Private to one locked mutation. Opaque records never become selectable or enter receipts. */
export class OAuthStoreFields {
  private readonly bundles = new Map<string, Bundle>();
  private readonly originals = new Map<ProviderAccountSet, string>();
  private readonly opaque: Fields = Object.create(null);

  capture(provider: string, raw: unknown, set: ProviderAccountSet | null, parsed?: (ProviderAccount | null)[]): void {
    if (set) this.originals.set(set, provider);
    const rows: Bundle["rows"] = new Map();
    const opaque: Bundle["opaque"] = [];
    if (parsed && isFields(raw) && Array.isArray(raw.accounts)) {
      const entries = raw.accounts;
      parsed.forEach((account, index) => {
        const value = entries[index];
        if (!account) opaque.push({ index, value });
        else {
          const fields = rows.get(account.id) ?? [];
          fields.push({
            index, extra: extensions(value, accountFields), token: tokenExtensions(value.credential, account.credential),
            pause: account.pauseEvidence && {
              revision: account.pauseRevision,
              evidence: extensions(value.pauseEvidence, { statusCode: true, message: true, appealUrl: true, appealText: true }),
            },
            proof: account.credentialRevision && {
              id: account.credentialRevision.id, fields: extensions(value.credentialRevision, account.credentialRevision),
            },
          });
          rows.set(account.id, fields);
        }
      });
      const active = raw.activeAccountId;
      const selectedOpaque = typeof active === "string" && !rows.has(active)
        && opaque.some(({ value }) => isFields(value) && value.id === active);
      this.bundles.set(provider, {
        extra: extensions(raw, setFields), rows, opaque, original: set,
        opaqueSelection: selectedOpaque ? {
          activeAccountId: active, selectionRevision: raw.selectionRevision,
          priorityRevision: raw.priorityRevision, manualSelectionRevision: raw.manualSelectionRevision,
        } : undefined,
      });
      if (!set) this.opaque[provider] = raw;
    } else if (set) {
      // A legacy provider value is the token itself, never bundle metadata.
      rows.set(set.activeAccountId, [{ index: 0, extra: {}, token: tokenExtensions(raw, set.accounts[0].credential) }]);
      this.bundles.set(provider, { extra: {}, rows, opaque });
    } else {
      this.opaque[provider] = raw;
    }
  }

  hasOpaqueProvider(provider: string): boolean {
    return Object.hasOwn(this.opaque, provider);
  }

  acceptSelection(provider: string): void {
    const bundle = this.bundles.get(provider);
    if (bundle) delete bundle.opaqueSelection;
  }

  /** A roster change fences both readers without choosing the fallback on disk. */
  advanceOpaqueSelection(provider: string, revision: string): void {
    const selection = this.bundles.get(provider)?.opaqueSelection;
    if (!selection) return;
    const prior = selection.selectionRevision;
    if (typeof prior === "string") {
      if (selection.manualSelectionRevision === prior) selection.manualSelectionRevision = revision;
      if (selection.priorityRevision === prior) selection.priorityRevision = revision;
    }
    selection.selectionRevision = revision;
  }

  removedOpaqueAccount(provider: string): boolean {
    return this.bundles.get(provider)?.removedOpaque === true;
  }

  /** An explicitly named deletion can also target an account a newer client wrote. */
  removeOpaqueAccount(provider: string, id: string): boolean {
    const bundle = this.bundles.get(provider);
    if (!bundle) return false;
    const keep = bundle.opaque.filter(({ value }) => !isFields(value) || value.id !== id);
    if (keep.length === bundle.opaque.length) return false;
    bundle.opaque = keep;
    bundle.removedOpaque = true;
    if (bundle.opaqueSelection?.activeAccountId === id) this.acceptSelection(provider);
    if (this.hasOpaqueProvider(provider)) {
      // No working set exists for the ordinary mutation loop to fence.
      this.advanceOpaqueSelection(provider, crypto.randomUUID());
      const remaining = renderBundle(bundle);
      if (remaining) this.opaque[provider] = remaining;
      else delete this.opaque[provider];
    }
    return true;
  }

  private cleared?: string;

  clearProvider(provider: string): void {
    this.cleared = provider;
  }

  render(store: AuthStore): Fields {
    const cleared = this.cleared;
    const disk: Fields = Object.assign(Object.create(null), this.opaque);
    const live = new Set(Object.values(store));
    for (const [set, provider] of this.originals) {
      if (live.has(set) || store[provider] || provider === cleared) continue;
      const remaining = renderBundle(this.bundles.get(provider)!);
      if (remaining) disk[provider] = remaining;
    }
    if (cleared !== undefined) delete disk[cleared];
    for (const [provider, set] of Object.entries(store)) {
      const source = this.originals.get(set) ?? provider; // a rekey moves the entire set
      const bundle = this.bundles.get(source);
      if (this.hasOpaqueProvider(provider) && (!bundle || source !== provider)) {
        throw new Error("Unrecognized OAuth provider already occupies this slot");
      }
      disk[provider] = bundle ? renderBundle(bundle, set) : { ...set, accounts: set.accounts.map(withUsedTokenPause) };
    }
    return disk;
  }
}
