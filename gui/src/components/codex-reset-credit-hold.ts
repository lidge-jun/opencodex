import type { ResetCreditRequest } from "./codex-account-pool-handlers";
import type { CodexResetCredit } from "./codex-account-pool-utils";

/**
 * A chosen-credit spend whose outcome is unknown (timeout, unreadable or unrecognised answer).
 * It may have spent the credit, so until a definite answer arrives the only post allowed for
 * that account is a retry of this exact credit and operation id. Kept per dashboard target and
 * account so closing and reopening the dialog cannot lose it; `credit` is the row as it was
 * listed, for display after it stops being listed.
 */
export type ResetCreditHold = ResetCreditRequest & { credit?: CodexResetCredit };

const STORAGE_KEY = "ocx.codexResetCreditHolds.v1";
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The Map is authoritative even when sessionStorage is denied; storage only restores holds
// a reload lost, so a retry still finds its id in the same tab.
const holds = new Map<string, ResetCreditHold>();

const keyOf = (scope: string, accountId: string) => JSON.stringify([scope, accountId]);

function valid(value: unknown): value is ResetCreditHold {
  if (!value || typeof value !== "object") return false;
  const { creditId, operationId } = value as Record<string, unknown>;
  return typeof creditId === "string" && creditId !== "" && typeof operationId === "string" && OPERATION_ID.test(operationId);
}

function stored(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function readResetCreditHold(scope: string, accountId: string): ResetCreditHold | null {
  const key = keyOf(scope, accountId);
  const live = holds.get(key);
  if (live) return live;
  const restored = stored()[key];
  if (!valid(restored)) return null;
  holds.set(key, restored);
  return restored;
}

export function writeResetCreditHold(scope: string, accountId: string, hold: ResetCreditHold | null): void {
  const key = keyOf(scope, accountId);
  if (hold) holds.set(key, hold);
  else holds.delete(key);
  try {
    const next = stored();
    if (hold) next[key] = hold;
    else delete next[key];
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch { /* The Map remains authoritative when persistence is unavailable. */ }
}
