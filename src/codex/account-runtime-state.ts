import { setDecisionAccountUsable } from "../lib/decision-quota-sink";
import { captureConfigGeneration, type GenerationContext } from "../lib/state-store-sweeper";
import { isCodexAccountGenerationLive } from "./account-store";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import { invalidateRetainedNativeMainLogin } from "./native-main-credentials";
import { generationAlreadyReconciled, generationWriterIsStale } from "../lib/generation-fence";
import type { CodexAccountCredentialRecord } from "../types";

/**
 * Accounts quarantined for reauthentication, each remembering WHICH credential produced the
 * evidence (#2892 gap 4).
 *
 * A 401 describes one credential, not an account. Recording only the id let a 401 raced by a
 * cross-process credential replacement quarantine the replacement: the flag outlived the credential
 * it was evidence about, and routing then refused a perfectly good credential until a restart. A
 * post-write re-read cannot fix that — the replacement may land at any point after the write — so
 * the generation travels WITH the flag and is checked when the flag is read.
 *
 * `undefined` means "no credential generation was supplied", which stays account-wide: callers such
 * as a login flow have no specific credential in hand, and their quarantine must not silently expire.
 */
const reauthAccounts = new Map<string, number | undefined>();
let lastReconciledGeneration = 0;
let liveAccountIds = new Set<string>();

// Refusal evidence is independent of the ordinary quarantine flag. Profile switches make a key
// inapplicable, not forgotten; the oldest of at most 64 records is evicted to bound process state.
const refusedMainRefreshGrants = new Set<string>();
const MAX_REFUSED_MAIN_REFRESH_GRANTS = 64;

export function markMainRefreshGrantRejected(key: string): void {
  invalidateRetainedNativeMainLogin("revocation");
  refusedMainRefreshGrants.add(key);
  if (refusedMainRefreshGrants.size > MAX_REFUSED_MAIN_REFRESH_GRANTS) {
    refusedMainRefreshGrants.delete(refusedMainRefreshGrants.values().next().value!);
  }
}

export function isMainRefreshGrantRejected(key: string): boolean {
  return refusedMainRefreshGrants.has(key);
}

export function clearMainRefreshGrantRejection(key: string): void {
  refusedMainRefreshGrants.delete(key);
}


/** Quarantine a Codex account (or one credential generation) after an auth failure, and mark its advisory decision-quota row unusable so routing evidence cannot treat it as healthy. */
export function markAccountNeedsReauth(
  id: string,
  writerGeneration = captureConfigGeneration(),
  credentialGeneration?: number,
): void {
  if (generationWriterIsStale(writerGeneration, lastReconciledGeneration, () => liveAccountIds.has(id))) return;
  if (id === MAIN_CODEX_ACCOUNT_ID) invalidateRetainedNativeMainLogin("revocation");
  setDecisionAccountUsable(id === "__main__" ? "codex-main" : "codex", id, false, credentialGeneration);
  // An account-wide mark supersedes a generation-scoped one: it is the stronger claim.
  if (credentialGeneration === undefined || !reauthAccounts.has(id)) {
    reauthAccounts.set(id, credentialGeneration);
    return;
  }
  const existing = reauthAccounts.get(id);
  if (existing === undefined) return;
  reauthAccounts.set(id, Math.max(existing, credentialGeneration));
}

export function reconcileCodexReauthState(context: GenerationContext): number {
  if (generationAlreadyReconciled(context.generation, lastReconciledGeneration)) return 0;
  let removed = 0;
  for (const id of [...reauthAccounts.keys()]) {
    if (context.codexAccountIds.has(id)) continue;
    reauthAccounts.delete(id);
    removed += 1;
  }
  liveAccountIds = new Set(context.codexAccountIds);
  lastReconciledGeneration = context.generation;
  return removed;
}

export function isAccountNeedsReauth(id: string): boolean {
  if (!reauthAccounts.has(id)) return false;
  const credentialGeneration = reauthAccounts.get(id);
  if (credentialGeneration === undefined) return true;
  // The credential this evidence describes is gone, so the evidence is spent. Drop it rather than
  // re-deriving the same answer on every read.
  if (!isCodexAccountGenerationLive(id, credentialGeneration)) {
    reauthAccounts.delete(id);
    return false;
  }
  return true;
}

/**
 * Non-mutating reauthentication check over a caller's captured credential record. Account-wide
 * quarantine remains applicable without a record; generation-scoped evidence applies only to a
 * live captured record at that generation, without reloading or publishing the credential store.
 */
export function isAccountNeedsReauthForRecord(
  id: string,
  record: Pick<CodexAccountCredentialRecord, "credential" | "deletedAt" | "generation"> | null | undefined,
): boolean {
  if (!reauthAccounts.has(id)) return false;
  const credentialGeneration = reauthAccounts.get(id);
  if (credentialGeneration === undefined) return true;
  return !!record?.credential && record.deletedAt == null && record.generation === credentialGeneration;
}

/** Lift a reauth quarantine only when the proof matches the quarantined credential generation, and restore the advisory decision-quota row's usability. */
export function clearAccountNeedsReauth(id: string, credentialGeneration?: number): void {
  // A model response proves only the credential it used. Keep account-wide
  // quarantine and evidence from another generation intact.
  if (credentialGeneration !== undefined
    && (reauthAccounts.get(id) !== credentialGeneration
      || !isCodexAccountGenerationLive(id, credentialGeneration))) return;
  reauthAccounts.delete(id);
  setDecisionAccountUsable(id === "__main__" ? "codex-main" : "codex", id, true, credentialGeneration);
}
