import { setDecisionAccountUsable } from "../lib/decision-quota-sink";
import { captureConfigGeneration, type GenerationContext } from "../lib/state-store-sweeper";
import { isCodexAccountGenerationLive, readCodexAccountRecord } from "./account-store";
import { evidenceStands, gatherEvidence, onBearerVerdictLifted, verdictStandsFor, type AccountEvidence } from "./refresh-grant-state";
import { MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import { invalidateRetainedNativeMainLogin } from "./native-main-credentials";
import type { CodexAccountCredentialRecord } from "../types";
import { generationAlreadyReconciled, generationWriterIsStale } from "../lib/generation-fence";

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
/**
 * Marks that repeat a terminal verdict of the credential store. Another process can lift that verdict
 * without a new generation, and the mark then ends with it.
 */
const storedVerdictMarks = new Set<string>();
/** What was known when a mark was set. A completed validation since then, in any process, ends the mark. */
const markEvidence = new Map<string, AccountEvidence>();
const hasStoredVerdict = (id: string, generation: number): boolean => {
  try {
    const record = readCodexAccountRecord(id);
    return record?.generation === generation && record.lastCodexValidationTerminal === true;
  } catch { return false; }
};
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
  evidence?: AccountEvidence,
): void {
  if (generationWriterIsStale(writerGeneration, lastReconciledGeneration, () => liveAccountIds.has(id))) return;
  if (evidence && !verdictStandsFor(id, evidence)) return;
  if (id === MAIN_CODEX_ACCOUNT_ID) invalidateRetainedNativeMainLogin("revocation");
  setDecisionAccountUsable(id === "__main__" ? "codex-main" : "codex", id, false, credentialGeneration);
  // An account-wide mark supersedes a generation-scoped one: it is the stronger claim.
  const marked = reauthAccounts.has(id);
  const existing = reauthAccounts.get(id);
  if (credentialGeneration === undefined) {
    reauthAccounts.set(id, undefined);
    storedVerdictMarks.delete(id);
    markEvidence.delete(id);
    return;
  }
  if (marked && (existing === undefined || existing > credentialGeneration)) return;
  // A mark with evidence of its own does not start to depend on the store.
  if (id !== MAIN_CODEX_ACCOUNT_ID && (!marked || existing !== credentialGeneration || storedVerdictMarks.has(id))
    && hasStoredVerdict(id, credentialGeneration)) storedVerdictMarks.add(id);
  else storedVerdictMarks.delete(id);
  const known = evidence ?? (id === MAIN_CODEX_ACCOUNT_ID ? undefined : gatherEvidence(id, credentialGeneration));
  if (known) markEvidence.set(id, known);
  else markEvidence.delete(id);
  reauthAccounts.set(id, credentialGeneration);
}

export function reconcileCodexReauthState(context: GenerationContext): number {
  if (generationAlreadyReconciled(context.generation, lastReconciledGeneration)) return 0;
  let removed = 0;
  for (const id of [...reauthAccounts.keys()]) {
    if (context.codexAccountIds.has(id)) continue;
    reauthAccounts.delete(id);
    storedVerdictMarks.delete(id);
    markEvidence.delete(id);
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
    storedVerdictMarks.delete(id);
    markEvidence.delete(id);
    return false;
  }
  const evidence = markEvidence.get(id);
  if ((storedVerdictMarks.has(id) && !hasStoredVerdict(id, credentialGeneration))
    || (evidence && !evidenceStands(readCodexAccountRecord(id) ?? undefined, evidence))) {
    clearAccountNeedsReauth(id, credentialGeneration);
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
  record: Pick<CodexAccountCredentialRecord, "credential" | "deletedAt" | "generation" | "lastCodexValidationTerminal" | "accessTokenGeneration" | "codexValidation"> | null | undefined,
): boolean {
  if (!reauthAccounts.has(id)) return false;
  const credentialGeneration = reauthAccounts.get(id);
  if (credentialGeneration === undefined) return true;
  const evidence = markEvidence.get(id);
  return !!record?.credential && record.deletedAt == null && record.generation === credentialGeneration
    && (!evidence || evidenceStands(record, evidence))
    && (!storedVerdictMarks.has(id) || record.lastCodexValidationTerminal === true);
}

/** Lift a reauth quarantine only when the proof matches the quarantined credential generation, and restore the advisory decision-quota row's usability. */
export function clearAccountNeedsReauth(id: string, credentialGeneration?: number): void {
  // A model response proves only the credential it used. Keep account-wide
  // quarantine and evidence from another generation intact.
  if (credentialGeneration !== undefined
    && (reauthAccounts.get(id) !== credentialGeneration
      || !isCodexAccountGenerationLive(id, credentialGeneration))) return;
  reauthAccounts.delete(id);
  storedVerdictMarks.delete(id);
  markEvidence.delete(id);
  setDecisionAccountUsable(id === "__main__" ? "codex-main" : "codex", id, true, credentialGeneration);
}
onBearerVerdictLifted(clearAccountNeedsReauth);
