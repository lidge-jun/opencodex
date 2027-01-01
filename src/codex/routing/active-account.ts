import { saveConfigPreservingClaudeCode } from "../../config";
import { isConfigWriteRefusal } from "../../config/write-refusal";
import { keepUnsavedEdits } from "../../config/live-undo";
import { clearCodexAccountPin, pinnedCodexAccountId } from "../account-priority";
import {
  POOL_KEY_CODEX,
  clearPoolRotationState,
  normalizeCodexAccountPoolStrategy,
  seedPoolRotationAccount,
} from "../../oauth/pool-kernel";
import type { OcxConfig } from "../../types";
import { clearThreadAccountMap } from "./thread-affinity";
import {
  NATIVE_MODEL_QUOTA_SCOPES,
  codexPoolKeyForScope,
  deleteAccountHealth,
  deleteScopedHealth,
  getAccountHealth,
  isIndependentCodexQuotaScope,
  listScopedHealthEntries,
  preservedCooldownFields,
  setAccountHealth,
  setScopedHealth,
  type CodexUpstreamHealth,
} from "./health-store";

let manualSelectionRevision = 0;
export function currentManualSelectionRevision(): number { return manualSelectionRevision; }

let runtimeActiveCodexAccountId: string | undefined;

/** Manual selection resets transient routing evidence without bypassing a real 429 cooldown. */
export function resetCodexRoutingForManualSelection(accountId: string): void {
  manualSelectionRevision += 1;
  clearThreadAccountMap({ preserveConversationStateIssuers: true });
  // Manual selection is the operator source of truth — drop any automatic runtime cursor.
  runtimeActiveCodexAccountId = undefined;
  // A pool-driven promote must never create or move a preference, or the pool would manufacture an
  // operator intent nobody expressed.
  manualPreference.set(POOL_KEY_CODEX, accountId);
  // Seed the RR ring so the next unbound new session honors the manually selected account
  // under round-robin (affinity-cleared threads / null threadId). Fill-first already follows
  // config.activeCodexAccountId, which the caller persists before invoking this.
  seedPoolRotationAccount(POOL_KEY_CODEX, accountId);
  for (const scope of new Set(Object.values(NATIVE_MODEL_QUOTA_SCOPES))) {
    if (isIndependentCodexQuotaScope(scope)) {
      seedPoolRotationAccount(codexPoolKeyForScope(scope), accountId);
      manualPreference.set(codexPoolKeyForScope(scope), accountId);
    }
  }
  // Quota avoidance is a preference, like the soft avoid dropped above, and an operator naming
  // this account has overruled it. The hard cooldown is the part that survives.
  const overrule = (health: CodexUpstreamHealth) => {
    const { quotaAvoidUntil: _avoid, ...retained } = preservedCooldownFields(health);
    return retained;
  };
  const current = getAccountHealth(accountId);
  if (current) {
    const retained = overrule(current);
    if (Object.keys(retained).length === 0) deleteAccountHealth(accountId);
    else setAccountHealth(accountId, { consecutiveFailures: 0, ...retained });
  }
  for (const [scope, health] of [...(listScopedHealthEntries(accountId))]) {
    const retained = overrule(health);
    if (Object.keys(retained).length === 0) deleteScopedHealth(accountId, scope);
    else setScopedHealth(accountId, scope, { consecutiveFailures: 0, ...retained });
  }
}

// Operator released the selection instead of naming a new account: return routing to automatic
// without steering.
export function resetCodexRoutingForClearedSelection(): void {
  runtimeActiveCodexAccountId = undefined;
  manualPreference.delete(POOL_KEY_CODEX);
  clearPoolRotationState(POOL_KEY_CODEX);
  for (const scope of new Set(Object.values(NATIVE_MODEL_QUOTA_SCOPES))) {
    if (isIndependentCodexQuotaScope(scope)) {
      clearPoolRotationState(codexPoolKeyForScope(scope));
      manualPreference.delete(codexPoolKeyForScope(scope));
    }
  }
}

/** Effective active: automatic runtime cursor, else operator/persisted selection. */
/** Unspent operator selections, keyed by pool scope. */
const manualPreference = new Map<string, string>();

export function consumeManualPreference(accountId: string, poolKey: string): void {
  if (manualPreference.get(poolKey) === accountId) manualPreference.delete(poolKey);
}

/**
 * Drop an account's preference in every scope. Pause and exclusion do not route through
 * `resetCodexRoutingForManualSelection`, so without this a preference could outlive the
 * account it names and keep suppressing the automatic cursor.
 */
export function forgetManualPreference(accountId: string): void {
  for (const [poolKey, preferred] of manualPreference) {
    if (preferred === accountId) manualPreference.delete(poolKey);
  }
}

// True while an unspent operator selection for this scope names a DIFFERENT account than the
// automatic pick about to be recorded.
export function manualPreferenceBlocks(poolKey: string, accountId: string): boolean {
  const preferred = manualPreference.get(poolKey);
  return preferred !== undefined && preferred !== accountId;
}

/** The unspent operator selection for this pool scope, if any. Read-only. */
export function unspentManualPreference(poolKey: string): string | undefined {
  return manualPreference.get(poolKey);
}

export function getEffectiveActiveCodexAccountId(config: OcxConfig): string | undefined {
  return runtimeActiveCodexAccountId ?? config.activeCodexAccountId;
}

/**
 * Whether the account routing is currently on is there because an operator asked
 * for it, rather than because a strategy landed on it. Surfaces read this instead
 * of comparing the stored pin themselves, which would report a pin that a later
 * automatic pick has already moved past.
 */
export function isEffectiveCodexAccountPinned(config: OcxConfig): boolean {
  const pinned = pinnedCodexAccountId(config);
  return pinned !== undefined && pinned === getEffectiveActiveCodexAccountId(config);
}

/**
 * Automatic strategy / failover cursor only — never mutates `config.activeCodexAccountId`
 * so an unrelated `saveConfig` cannot persist transient rotation as operator selection.
 */
export function rememberActiveCodexAccount(_config: OcxConfig, accountId: string): void {
  runtimeActiveCodexAccountId = accountId;
}

function releaseCodexAccountPinFor(config: OcxConfig, accountId: string): boolean {
  const pinned = pinnedCodexAccountId(config);
  if (pinned === undefined || pinned === accountId) return false;
  clearCodexAccountPin(config);
  return true;
}

/** Persist operator (or quota-strategy) active selection to config + disk. */
export function setActiveCodexAccount(config: OcxConfig, accountId: string): void {
  runtimeActiveCodexAccountId = undefined;
  const releasedPin = releaseCodexAccountPinFor(config, accountId);
  if (config.activeCodexAccountId === accountId && !releasedPin) return;
  config.activeCodexAccountId = accountId;
  persistRoutingSelection(config);
}

let reportedUnsavedSelection = false;
/**
 * Save a selection a request made. When the file holds something a later build wrote and the write is
 * refused for it, the selection stays in memory: the request must not fail.
 */
export function persistRoutingSelection(config: OcxConfig): void {
  try { saveConfigPreservingClaudeCode(config); }
  catch (error) {
    if (!isConfigWriteRefusal(error)) throw error;
    keepUnsavedEdits(config, [["activeCodexAccountId"], ["activeCodexAccountPinned"]]);
    if (!reportedUnsavedSelection) console.warn(`⚠️  The selected Codex account was not saved. ${error.message}`);
    reportedUnsavedSelection = true;
  }
}

/** Quota strategy persists; RR/fill-first keep a process-local cursor only. */
export function promoteActiveCodexAccount(config: OcxConfig, accountId: string): void {
  if (normalizeCodexAccountPoolStrategy(config.accountPoolStrategy) === "quota") {
    setActiveCodexAccount(config, accountId);
    return;
  }
  releaseCodexAccountPinFor(config, accountId);
  rememberActiveCodexAccount(config, accountId);
}

export function clearAllManualPreferences(): void {
  manualPreference.clear();
}

export function forgetRuntimeActiveCodexAccount(): void {
  runtimeActiveCodexAccountId = undefined;
}

export function forgetRoutingPreferencesOutside(codexAccountIds: ReadonlySet<string>): void {
  for (const [poolKey, preferred] of manualPreference) {
    if (codexAccountIds.has(preferred)) continue;
    manualPreference.delete(poolKey);
  }
}
