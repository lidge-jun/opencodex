/**
 * Reserved-link removal and retirement replay.
 */
import { removeReserved } from "./link-remove-execute";
export { removeReserved };
import { removalMode } from "./link-remove-mode";
import { fail, readStoreFor, type LinkRouteState } from "./link-route-state";
import { type LinkStore } from "../../link/store";
import { readLinkRetirement, reownLinkRetirement, type LinkRetirement } from "../../link/retirement";
import type { ManagementContext } from "./context";
import { journalPathFor, journalUnreadable, resumedRevokeJournal, retirementOwner, settleResumedRevoke } from "./link-operation";
import { findOperation, readOperationsJournal } from "../../link/operations-journal";

/**
 * A fresh removal that meets an interrupted removal's receipt continues it only under the same identity (#8416).
 * While the owning entry is journalled, only that operation continues it (its replay resumes the receipt and settles
 * the entry from its own evidence); anything else would be credited with a removal, or a Child purge, it never ran
 * and would clear the receipt the owner settles from. A receipt with no owner, or whose owning entry the journal has
 * pruned, has no evidence any new journal entry could truthfully settle from, not even one reusing the old id: only a
 * plain revoke, which writes no journal and claims no outcome, may finish it.
 * A plain --force may finish any receipt: it removes the link and its key locally, claims no Child cleanup, writes no
 * journal and leaves an owning entry with the outcome it recorded. It is the way out when the recorded cleanup cannot
 * be repeated (a purge already removed the Child's executable).
 */
export function foreignRetirement(ctx: ManagementContext, receipt: ReturnType<typeof readLinkRetirement>, operationId: string | undefined, force: boolean): Response | null {
  if (!receipt || (operationId === undefined && force)) return null;
  let ownerJournalled = false;
  if (receipt.operationId !== undefined) {
    try { ownerJournalled = retirementOwner(readOperationsJournal(journalPathFor(ctx)), receipt) !== undefined; } catch {
      return journalUnreadable();
    }
  }
  if (ownerJournalled) {
    return receipt.operationId === operationId ? null
      : fail("link_retirement_owned", `This link's removal was interrupted under operation ${receipt.operationId}; repeat it with --operation-id ${receipt.operationId} to finish it, or remove it locally with --force and no --operation-id.`, 409);
  }
  return operationId === undefined ? null
    : fail("link_retirement_owned", "This link's removal was interrupted with no journalled operation left to settle it; repeat ocx link revoke without --operation-id (with --force if its Child cleanup cannot run again) to finish it.", 409);
}

/**
 * Before a recorded revoke replays its outcome, finish the retirement it left behind (#8416). A revoke interrupted
 * after its record removal, or one whose post-commit cleanup failed, would otherwise replay as committed (or unknown)
 * with the retired device's route intent, the listener reconciliation and the receipt still pending. The cleanup
 * resumes in the receipt's own mode; once it finishes, a revoke whose removal intent preceded the record's
 * disappearance is settled as committed. Returns the cleanup's failure, or null to replay.
 *
 * A resume takes the link's Child-job reservation first (unless the caller already holds it), as a fresh removal
 * does: a job admitted after the restart must not run while the resume revokes its key. While the record is still
 * listed (the process died after claiming the receipt), the resumed revoke and removal are marked on this entry.
 * Only this operation's own receipt, in the mode it asked for, is resumed: a receipt another removal claimed
 * (another operation, or none) leaves the recorded outcome to replay as it stands.
 */
export async function resumeRetirementBeforeReplay(
  ctx: ManagementContext, state: LinkRouteState, id: string, operation: { id: string; digest: string }, force: boolean, purge: boolean, reserve: boolean,
): Promise<Response | null> {
  let receipt: ReturnType<typeof readLinkRetirement>;
  let recordListed: boolean;
  try {
    const op = findOperation(readOperationsJournal(journalPathFor(ctx)), operation.id);
    if (!op || op.kind !== "revoke" || op.digest !== operation.digest || op.linkId !== id) return null;
    receipt = readLinkRetirement(id);
    recordListed = readStoreFor(ctx).links.some(link => link.id === id);
  } catch { return fail("link_remove_failed", "The link retirement could not be read.", 503); }
  // A plain --force took this operation's receipt over and stopped (or died) before committing anything: the record is still
  // listed and its key still present, so the force removed nothing and this operation takes its receipt back and finishes
  // from its own evidence. Once the force has revoked the key or removed the record, the receipt stays the force's.
  // A lease's key is its record (link.ephemeral/1): it is intact while that exact record is still listed.
  const keyIntact = (held: LinkRetirement): boolean => held.link.lease
    ? readStoreFor(ctx).links.some(link => JSON.stringify(link) === JSON.stringify(held.link))
    : (ctx.config.apiKeys ?? []).some(key => key.id === held.link.apiKeyId);
  if (receipt && receipt.operationId === undefined && receipt.formerOwner === operation.id && receipt.mode === removalMode(force, purge)
    && recordListed && keyIntact(receipt)) {
    try {
      if (reownLinkRetirement(receipt, operation.id)) receipt = readLinkRetirement(id);
    } catch { return fail("link_remove_failed", "The link retirement could not be updated.", 503); }
  }
  // Another identity's receipt is left alone; replay then cannot settle committed while it is outstanding (recoverRevoke).
  if (!receipt || receipt.operationId !== operation.id || receipt.mode !== removalMode(force, purge)) return null;
  let releaseLink: (() => void) | null = null;
  if (reserve) {
    const { childOpsEngineFor } = await import("./link-child-ops-routes");
    releaseLink = childOpsEngineFor(state).reserve(id);
    if (!releaseLink) return fail("link_operation_in_progress", "A Child operation is running on this link; wait for it to finish, then remove the link.", 409);
  }
  try {
    const resumed = await removeReserved(ctx, state, id, receipt.link, receipt, force, purge, resumedRevokeJournal(ctx, operation.id, recordListed));
    if (resumed.status === 200) return null;
    try { await settleResumedRevoke(ctx, operation.id, resumed); } catch { /* the entry stays open: suspended, and replayed on repeat */ }
    return resumed;
  } finally { releaseLink?.(); }
}

/** The link a removal acts on: its retirement receipt (an interrupted removal) or its stored record. */
export function readRemovalTarget(ctx: ManagementContext, id: string):
  | { record: LinkStore["links"][number]; receipt: ReturnType<typeof readLinkRetirement> }
  | { response: Response } {
  let receipt: ReturnType<typeof readLinkRetirement>;
  let found: LinkStore["links"][number] | undefined;
  try {
    receipt = readLinkRetirement(id);
    found = readStoreFor(ctx).links.find(link => link.id === id);
  } catch { return { response: fail("link_remove_failed", "The link retirement could not be read.", 503) }; }
  if (!found && !receipt) return { response: fail("link_not_found", "The link was not found.", 404) };
  if (receipt && found && JSON.stringify(found) !== JSON.stringify(receipt.link)) return { response: fail("link_changed", "The link changed during removal.", 409) };
  return { record: receipt?.link ?? { ...found! }, receipt };
}


