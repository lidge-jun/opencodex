import { createHash } from "node:crypto";
import type { CodexAccountCredentialRecord, OcxConfig } from "../types";
import { isSelectableCodexPoolAccount } from "./account-id";
import { getValidCodexToken, loadCodexAccountRecordSnapshot } from "./account-store";
import {
  getMainAccountToken,
  getValidMainAccountToken,
  MAIN_CODEX_ACCOUNT_ID,
  type NativeMainRefreshDependencies,
} from "./main-account";

export const DIRECT_CALLER_ACCOUNT_PREFIX = "__direct_codex__:";

export interface CodexModelEntitlementCredentialSnapshot {
  readonly accountId: string;
  readonly accessToken: string;
  readonly chatgptAccountId: string;
  /** Stable local identity for rejecting a catalog commit after credential replacement. */
  readonly credentialIdentity: string;
}

export interface CodexModelEntitlementResolveOptions {
  readonly fetcher?: typeof fetch;
  /** Without a usable caller version, the local runtime and gated floor determine the roster. */
  readonly clientVersion?: string | null;
  /** Use the locally trusted version for Ultra Fast roster evidence. */
  readonly ultraFast?: true;
  readonly loadPersistedRuntime?: () => { selectedVersion?: string | null } | null;
  readonly nativeMainRefreshDependencies?: NativeMainRefreshDependencies;
  readonly now?: number;
  readonly signal?: AbortSignal;
  /** Test-only credential seam; production callers enumerate local main + Pool credentials. */
  readonly credentials?: readonly CodexModelEntitlementCredentialSnapshot[];
  /** Test-only seam for proving lifecycle exclusions happen before credential reads. */
  readonly credentialSnapshot?: typeof accountCredentialSnapshot;
  /** Accounts whose credentials must not be read while another lifecycle owns them. */
  readonly excludeAccountIds?: ReadonlySet<string>;
  readonly credentialMutationEpoch?: number;
  /** Release the native-main admission lease before upstream work so a profile drain can proceed. */
  readonly releaseNativeMainCredentialLease?: () => void;
}

/** An identity resolver scoped to one caller's pass, reading each backing store at most once. */
export function credentialIdentityResolver(): (accountId: string) => string | undefined {
  let records: Readonly<Record<string, CodexAccountCredentialRecord>> | undefined;
  let mainRead = false;
  let mainIdentity: string | undefined;
  return (accountId: string): string | undefined => {
    if (accountId.startsWith(DIRECT_CALLER_ACCOUNT_PREFIX)) {
      return `direct:${accountId.slice(DIRECT_CALLER_ACCOUNT_PREFIX.length)}`;
    }
    if (accountId === MAIN_CODEX_ACCOUNT_ID) {
      if (!mainRead) {
        const token = getMainAccountToken();
        mainIdentity = token ? `main:${token.chatgptAccountId}` : undefined;
        mainRead = true;
      }
      return mainIdentity;
    }
    records ??= loadCodexAccountRecordSnapshot();
    const record = records[accountId];
    if (!record?.credential || record.deletedAt != null) return undefined;
    return `pool:${record.generation}:${record.credential.chatgptAccountId}`;
  };
}

/** Single-id resolution. Identical to one call through a fresh {@link credentialIdentityResolver}. */
export function currentCredentialIdentity(accountId: string): string | undefined {
  return credentialIdentityResolver()(accountId);
}

export async function accountCredentialSnapshot(
  accountId: string,
  options: Pick<
    CodexModelEntitlementResolveOptions,
    "nativeMainRefreshDependencies" | "releaseNativeMainCredentialLease" | "signal"
  > = {},
): Promise<CodexModelEntitlementCredentialSnapshot | null> {
  if (accountId === MAIN_CODEX_ACCOUNT_ID) {
    try {
      const token = await getValidMainAccountToken({
        signal: options.signal,
        ...(options.nativeMainRefreshDependencies ?? {}),
      });
      return token
        ? {
          accountId,
          accessToken: token.accessToken,
          chatgptAccountId: token.chatgptAccountId,
          credentialIdentity: `main:${token.chatgptAccountId}`,
        }
        : null;
    } finally {
      // The lifecycle lease fences only this credential read; releasing here —
      // on success and on a credential-ownership failure alike — keeps a
      // profile drain from waiting on the roster fetches that follow.
      options.releaseNativeMainCredentialLease?.();
    }
  }
  try {
    const token = await getValidCodexToken(accountId);
    return {
      accountId,
      accessToken: token.accessToken,
      chatgptAccountId: token.chatgptAccountId,
      credentialIdentity: `pool:${token.generation}:${token.chatgptAccountId}`,
    };
  } catch {
    return null;
  }
}

export function credentialFingerprint(credential: { accessToken: string; chatgptAccountId?: string }): string {
  // Token-only roster requests omit the account header, just as the Direct transport does.
  return createHash("sha256").update(credential.accessToken).update("\0").update(credential.chatgptAccountId ?? "").digest("hex");
}

export function directCallerCredential(headers: Headers): CodexModelEntitlementCredentialSnapshot | null {
  const match = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization")?.trim() ?? "");
  if (!match) return null;
  const accessToken = match[1]!;
  const chatgptAccountId = headers.get("chatgpt-account-id")?.trim() ?? "";
  const fingerprint = credentialFingerprint({ accessToken, chatgptAccountId });
  return {
    accountId: `${DIRECT_CALLER_ACCOUNT_PREFIX}${fingerprint}`,
    accessToken,
    chatgptAccountId,
    credentialIdentity: `direct:${fingerprint}`,
  };
}

export function candidateAccountIds(config: Pick<OcxConfig, "codexAccounts">): string[] {
  return [
    MAIN_CODEX_ACCOUNT_ID,
    ...(config.codexAccounts ?? [])
      .filter(isSelectableCodexPoolAccount)
      .map(account => account.id),
  ];
}

export function normalizedCandidateAccountIds(config: Pick<OcxConfig, "codexAccounts">): string[] {
  return [...new Set(candidateAccountIds(config))].sort();
}
