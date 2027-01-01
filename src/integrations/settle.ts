/**
 * Settle the interrupted change of one client on request, without starting another one.
 *
 * This is what Retry asks for. Planning the same operation again first would not do: the plan reads files that are still
 * half changed, and for Cline it is refused until the pair is whole. Settling only finishes or undoes what is on disk.
 *
 * Contract: structure/clients/integration-recovery.md.
 */
import { interruptedChangesOf, unreachableReason } from "./interrupted";
import type { JournalEntry } from "./journal";
import type { IntegrationPlanOperation } from "./mutation-plan";
import type { IntegrationClientId } from "./registry";
import { readIntegrationState } from "./state";
import { createIntegrationStateStore, type IntegrationStateStore } from "./store";
import { lockKey } from "./writer-lock";
import { recoverIntegrationCoordinated, type CoordinatedIntegrationOptions, type IntegrationWriteInput, type WriteRefused } from "./writer";

/** An operation the person asked for that did not take effect. It still needs their confirmation. */
interface ResumableOperation {
  operation: IntegrationPlanOperation;
  /** Restore only: the operation to undo. */
  opId?: string;
}

export interface SettledIntegration {
  ok: true;
  clientId: IntegrationClientId;
  /** Whether there was an interrupted change to settle. */
  changed: boolean;
  message: string;
  resume?: ResumableOperation;
}

/** What an undone change was for, or nothing when that can no longer be asked for in the same way. */
function resumable(entry: JournalEntry, input: IntegrationWriteInput, store: IntegrationStateStore): ResumableOperation | undefined {
  // The change may have been to a file this client no longer uses.
  const { configPath } = readIntegrationState({ ...input, store });
  if (lockKey(configPath) !== lockKey(entry.configPath)) return undefined;
  if (entry.kind === "apply") return { operation: "apply" };
  // The others need the ownership record or the history row, and those are bound to the path as it was written.
  if (configPath !== entry.configPath) return undefined;
  if (entry.kind === "refresh") return { operation: "apply" };
  if (entry.kind !== "restore") return { operation: entry.kind };
  // An undo is offered under the operation it was undoing. Its own ID never reached history.
  const original = entry.restores === undefined ? null : store.findOperation(entry.restores);
  if (original?.clientId !== entry.clientId || store.readSnapshot(original).kind === "expired") return undefined;
  return { operation: "restore", opId: original.opId };
}

export async function settleIntegrationCoordinated(
  input: IntegrationWriteInput,
  options?: Omit<CoordinatedIntegrationOptions, "undone">,
): Promise<SettledIntegration | WriteRefused> {
  const { clientId } = input;
  const store = input.store ?? createIntegrationStateStore();
  const found = interruptedChangesOf(store, clientId).length > 0;
  const undone: JournalEntry[] = [];
  const refused = await recoverIntegrationCoordinated({ ...input, store }, { ...options, undone: entry => { undone.push(entry); } });
  if (refused) return refused;
  const [left] = interruptedChangesOf(store, clientId);
  if (left) return { ok: false, clientId, reason: "unsafe", state: "unsafe", residual: true, message: unreachableReason(left) };
  // More than one can be left when Cline's directory changed in between. At most the current one can be offered.
  const resume = undone.map(entry => resumable(entry, input, store)).find(operation => operation !== undefined);
  return {
    ok: true, clientId, changed: found, message: found ? "the interrupted change was settled" : "nothing was interrupted",
    ...(resume ? { resume } : {}),
  };
}
