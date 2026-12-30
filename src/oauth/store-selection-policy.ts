import { randomUUID } from "node:crypto";
import { publishOAuthAccountPauseChange, publishOAuthAccountRoutingPolicyChange } from "../lib/account-selection-events";
import { isAnthropicInstanceId, type AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { AccountPauseDetails, AccountPauseEvidence } from "../types/account-auto-pause";
import { parseAnthropicAccountThreshold } from "./anthropic-account-threshold";
import { oauthCredentialSlot } from "./credential-siblings";
import { DEFAULT_ACCOUNT_PRIORITY, parseAccountPriority } from "./pool-kernel";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import { loadAuthStore, mutateStore } from "./store-io";
import { advancePolicyRevision, credentialGeneration, isUsableAccount } from "./store-normalize";
import type { OAuthAccountSelection, ProviderAccount, ProviderAccountSet } from "./types";

export type SetAccountPausedResult =
  | { status: "updated"; activeAccountId: string; activeAccountChanged: boolean }
  | { status: "unchanged"; activeAccountId: string; activeAccountChanged: boolean }
  | { status: "changed" }
  | { status: "not-found" };

export function accountSelection(set: ProviderAccountSet): OAuthAccountSelection {
  return { accountId: set.activeAccountId, ...(set.selectionRevision !== undefined ? { revision: set.selectionRevision } : {}) };
}

export function captureOAuthAccountSelection(provider: string): OAuthAccountSelection | null {
  const set = loadAuthStore()[oauthCredentialSlot(provider)] ?? null;
  return set ? accountSelection(set) : null;
}

const automaticSelectionLines = new Map<string, string>();
const MAX_AUTOMATIC_SELECTION_LINES = 1024;
const selectionLine = (provider: string, revision: string | undefined): string =>
  revision === undefined ? `unset:${provider}` : automaticSelectionLines.get(revision) ?? revision;

/** Whether only automatic rotation lies between two selections on the same provider. */
export function sameAutomaticSelectionLine(provider: string, left: OAuthAccountSelection, right: OAuthAccountSelection): boolean {
  if (left.revision === right.revision) return left.accountId === right.accountId;
  provider = oauthCredentialSlot(provider);
  return selectionLine(provider, left.revision) === selectionLine(provider, right.revision);
}

interface SelectionOptions {
  expectedSelection?: OAuthAccountSelection;
  allowAutomaticMoves?: boolean;
  expectedCredentialGeneration?: string;
  requireUsableAccount?: boolean;
}

export async function commitOAuthAccountSelection(
  provider: string, accountId: string, options: SelectionOptions = {},
): Promise<OAuthAccountSelection | null> {
  return writeSelection(provider, accountId, options);
}

async function writeSelection(
  provider: string, accountId: string, options: SelectionOptions, receipt?: { previousActiveAccountId: string },
): Promise<OAuthAccountSelection | null> {
  provider = oauthCredentialSlot(provider);
  const expected = options.expectedSelection ? { ...options.expectedSelection } : undefined;
  const { expectedCredentialGeneration, requireUsableAccount, allowAutomaticMoves } = options;
  const valid = (set: ProviderAccountSet): boolean => {
    if (expected && (set.activeAccountId !== expected.accountId || set.selectionRevision !== expected.revision)
      && !(allowAutomaticMoves && sameAutomaticSelectionLine(provider, expected, accountSelection(set)))) return false;
    const account = set.accounts.find(row => row.id === accountId);
    if (!account || account.paused === true || (requireUsableAccount && account.needsReauth === true)) return false;
    return expectedCredentialGeneration === undefined || credentialGeneration(account.credential) === expectedCredentialGeneration;
  };
  const pendingManual = (set: ProviderAccountSet | null | undefined) =>
    set?.manualSelectionRevision !== undefined && set.manualSelectionRevision === set.selectionRevision;
  const readSet = () => loadAuthStore()[provider] ?? null;
  const unchanged = allowAutomaticMoves ? readSet()?.activeAccountId : expected?.accountId;
  if (expected && unchanged === accountId && !pendingManual(readSet())) {
    const set = readSet();
    return set && valid(set) ? accountSelection(set) : null;
  }
  return await mutateStore(store => {
    const set = store[provider];
    if (!set || !valid(set)) return null;
    if (receipt) receipt.previousActiveAccountId = set.activeAccountId;
    if (expected && set.activeAccountId === accountId) {
      delete set.manualSelectionRevision;
      return accountSelection(set);
    }
    if (!expected || set.activeAccountId !== accountId) {
      const line = selectionLine(provider, set.selectionRevision);
      set.activeAccountId = accountId;
      set.selectionRevision = randomUUID();
      if (expected) {
        automaticSelectionLines.set(set.selectionRevision, line);
        if (automaticSelectionLines.size > MAX_AUTOMATIC_SELECTION_LINES) {
          automaticSelectionLines.delete(automaticSelectionLines.keys().next().value!);
        }
      }
      delete set.priorityRevision;
      if (expected || !isAnthropicInstanceId(provider)) delete set.manualSelectionRevision;
      else set.manualSelectionRevision = set.selectionRevision;
    }
    return accountSelection(set);
  }, [provider, accountId, expected, expectedCredentialGeneration]);
}

export function setActiveAccount(provider: string, accountId: string, options: { returnPrevious: true }): Promise<{ previousActiveAccountId: string } | null>;
export function setActiveAccount(provider: string, accountId: string): Promise<boolean>;
export async function setActiveAccount(provider: string, accountId: string, options?: { returnPrevious: true }) {
  if (!options?.returnPrevious) return (await commitOAuthAccountSelection(provider, accountId)) !== null;
  const receipt = { previousActiveAccountId: "" };
  return await writeSelection(provider, accountId, {}, receipt) ? receipt : null;
}

export async function setAccountAlias(provider: string, accountId: string, alias: string | undefined): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  return await mutateStore(store => {
    const account = store[provider]?.accounts.find(a => a.id === accountId);
    if (!account) return false;
    if (alias) account.alias = alias;
    else delete account.alias;
    return true;
  }, [provider, accountId, alias]);
}

async function mutateAnthropicRoutingPolicy(
  instance: AnthropicInstanceId,
  accountId: string,
  retainedValue: number | null,
  apply: (account: ProviderAccount) => boolean,
  priorityWrite: boolean,
  options: { assertBeforePersist?: () => void },
): Promise<boolean> {
  const result = await mutateStore(store => {
    const set = store[instance];
    const account = set?.accounts.find(row => row.id === accountId);
    if (!set || !account) return { status: "not-found" as const };
    const before = accountSelection(set);
    if (!apply(account)) return { status: "unchanged" as const };
    advancePolicyRevision(set, priorityWrite);
    return { status: "updated" as const, before, after: accountSelection(set) };
  }, [instance, accountId, retainedValue], {
    assertBeforePersist: options.assertBeforePersist,
    afterPersist: outcome => {
      if (outcome.status !== "updated") return;
      publishOAuthAccountRoutingPolicyChange(Object.freeze({
        provider: instance,
        before: Object.freeze(outcome.before),
        after: Object.freeze(outcome.after),
      }));
    },
  });
  return result.status !== "not-found";
}

/** Serialize policy with refresh/removal; stale pre-wait selection proposals must retry. */
export async function setAnthropicAccountThreshold(
  accountId: string,
  threshold: number | null,
  options: { assertBeforePersist?: () => void } = {},
): Promise<boolean> {
  return setAnthropicAccountThresholdForInstance("anthropic", accountId, threshold, options);
}

export async function setAnthropicAccountThresholdForInstance(
  instance: AnthropicInstanceId,
  accountId: string,
  threshold: number | null,
  options: { assertBeforePersist?: () => void } = {},
): Promise<boolean> {
  const normalized = threshold === null ? null : parseAnthropicAccountThreshold(threshold);
  if (threshold !== null && normalized === null) throw new Error("threshold must be an integer 0-100 or null");
  return mutateAnthropicRoutingPolicy(instance, accountId, normalized, account => {
    if ((account.autoSwitchThresholdOverride ?? null) === normalized) return false;
    if (normalized === null) delete account.autoSwitchThresholdOverride;
    else account.autoSwitchThresholdOverride = normalized;
    return true;
  }, false, options);
}

/** Persist one Anthropic account's selection order (default stored as absence). */
export async function setAnthropicAccountPriorityForInstance(
  instance: AnthropicInstanceId,
  accountId: string,
  priority: number | null,
  options: { assertBeforePersist?: () => void } = {},
): Promise<boolean> {
  const parsed = priority === null ? DEFAULT_ACCOUNT_PRIORITY : parseAccountPriority(priority);
  if (parsed === null) throw new Error("priority must be an integer -100..100 or null");
  const stored = parsed === DEFAULT_ACCOUNT_PRIORITY ? undefined : parsed;
  return mutateAnthropicRoutingPolicy(instance, accountId, stored ?? null, account => {
    if (account.priority === stored) return false;
    if (stored === undefined) delete account.priority;
    else account.priority = stored;
    return true;
  }, true, options);
}

function reconcileActiveAccountAfterPause(
  provider: string,
  set: ProviderAccountSet,
  account: ProviderAccount,
  accountId: string,
  paused: boolean,
): boolean {
  if (paused && set.activeAccountId === accountId) {
    const start = set.accounts.findIndex(candidate => candidate.id === accountId);
    const ring = [...set.accounts.slice(start + 1), ...set.accounts.slice(0, start)];
    const fallback = ring.find(candidate => isUsableAccount(candidate)
      && !(provider === "anthropic" && candidate.credential.source === "local-cli"
        && candidate.credential.expires <= Date.now() + REFRESH_SKEW_MS));
    if (!fallback) return false;
    set.activeAccountId = fallback.id;
    set.selectionRevision = randomUUID();
    return true;
  }
  if (!paused) {
    const active = set.accounts.find(candidate => candidate.id === set.activeAccountId);
    if ((!active || !isUsableAccount(active)) && account.needsReauth !== true) {
      set.activeAccountId = accountId;
      set.selectionRevision = randomUUID();
      return true;
    }
  }
  return false;
}

/** Persist an operator or automatic pause and move active selection to the next usable slot when needed. */
export async function setAccountPaused(
  provider: string,
  accountId: string,
  paused: boolean,
  automatic?: {
    generation: string; pauseRevision?: string; details: AccountPauseDetails; evidence?: AccountPauseEvidence;
    isCurrent?: () => boolean; assertPolicyBeforePersist?: () => void;
  },
  resumeGuard?: { generation: string; pauseRevision: string | undefined },
): Promise<SetAccountPausedResult> {
  provider = oauthCredentialSlot(provider);
  const result = await mutateStore(store => {
    const set = store[provider];
    const account = set?.accounts.find(candidate => candidate.id === accountId);
    if (!set || !account) return { status: "not-found" } as const;
    if (automatic && (automatic.isCurrent?.() === false || credentialGeneration(account.credential) !== automatic.generation
      || account.pauseRevision !== automatic.pauseRevision)) return { status: "not-found" } as const;
    if (resumeGuard && (paused || account.paused !== true || account.pauseRevision !== resumeGuard.pauseRevision
      || credentialGeneration(account.credential) !== resumeGuard.generation)) return { status: "changed" } as const;
    if (paused && account.paused === true) {
      return { status: "unchanged", activeAccountId: set.activeAccountId, activeAccountChanged: false } as const;
    }
    if (paused) account.paused = true; else delete account.paused;
    account.pauseRevision = randomUUID();
    if (automatic) account.pauseDetails = automatic.details; else delete account.pauseDetails;
    if (automatic?.evidence) account.pauseEvidence = automatic.evidence; else delete account.pauseEvidence;
    advancePolicyRevision(set);
    const activeAccountChanged = reconcileActiveAccountAfterPause(provider, set, account, accountId, paused);
    return { status: "updated", activeAccountId: set.activeAccountId, activeAccountChanged } as const;
  }, [provider, accountId, paused], {
    withConfigLock: !!automatic,
    assertBeforePersist: () => {
      automatic?.assertPolicyBeforePersist?.();
      if (automatic?.isCurrent?.() === false) throw new Error("Account auto-pause policy changed before persistence");
    },
  });
  if (result.status === "updated") publishOAuthAccountPauseChange(provider);
  return result;
}
