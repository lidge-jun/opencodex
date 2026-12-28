/**
 * Restore points over the role model history: list them, read what a restore has to undo, delete one.
 *
 * A point is one whole batch, and restoring it puts every role back to the state just before that
 * batch, so it undoes every later batch as well. Deleting a point hides it and nothing more: its rows
 * still count here for older points, so no role loses the earliest value it is owed.
 */
import { integrationsDir } from "../integrations/ownership";
import {
  appendRoleHistory,
  liveRoleHistoryRows,
  readRoleHistoryTail,
  type RecordedRoleModelChange,
  type RoleHistoryTail,
  type RoleModelChange,
} from "./role-model-history";

export interface RoleHistoryPoint {
  readonly batch: string;
  /** When the batch started. A restore puts back the state just before this. */
  readonly at: string;
  /** False for the newest point: it is the way back from what the files hold now. */
  readonly deletable: boolean;
  /** Changes made after this point are lost, so a restore to it is refused. */
  readonly incomplete?: true;
  readonly mirrorChanged?: true;
  /** The point this batch restored, when a restore wrote it. */
  readonly restores?: string;
  /** Newest first. */
  readonly changes: readonly Omit<RoleModelChange, "batch">[];
}

export interface RoleChangesSince {
  readonly at: string;
  /** Oldest first, deleted batches included. */
  readonly changes: readonly RecordedRoleModelChange[];
}

function pointsIn(tail: RoleHistoryTail, codexHome: string): RoleHistoryPoint[] {
  const live = liveRoleHistoryRows(tail, codexHome);
  return [...new Set(live.map(row => row.batch))].map((batch, index) => {
    const rows = live.filter(row => row.batch === batch);
    const oldest = rows.at(-1)!;
    const restores = rows.find(row => row.restores !== undefined)?.restores;
    return {
      batch,
      at: oldest.at,
      deletable: index > 0,
      ...(rows.some(row => row.omoBefore && Object.keys(row.omoBefore).length) ? { mirrorChanged: true } : {}),
      // Lost rows mark every older row, so the batch's oldest row carries the mark if any row does.
      ...(oldest.incomplete ? { incomplete: true } : {}),
      ...(restores !== undefined ? { restores } : {}),
      changes: rows.map(({ at, role, before, after }) => ({ at, role, before, after })),
    };
  });
}

/** Every point this Codex home's retained history holds, newest first, whatever a batch's size. */
export function listRoleHistoryPoints(codexHome: string, dir: string = integrationsDir()) {
  const tail = readRoleHistoryTail(dir);
  // A deleted point cannot be selected, even indirectly through a route snapshot.
  const retired = new Map<string, string>();
  for (const row of tail.rows) {
    if (row.codexHome === codexHome && row.retired) retired.set(row.batch, row.at);
  }
  return { points: pointsIn(tail, codexHome), retiredAt: [...retired.values()] };
}

/** The changes a restore to `batch` undoes. A role's first row holds what it had at the point. */
export function roleChangesSince(codexHome: string, batch: string, dir: string = integrationsDir()): RoleChangesSince | "not_found" | "incomplete" {
  const tail = readRoleHistoryTail(dir);
  const point = pointsIn(tail, codexHome).find(entry => entry.batch === batch);
  if (point === undefined) return "not_found";
  if (point.incomplete) return "incomplete";
  // By position in the file: batches can interleave, and a clock can move backwards.
  const rows = tail.rows.filter(row => row.codexHome === codexHome);
  return { at: point.at, changes: rows.slice(0, rows.findLastIndex(row => row.batch === batch) + 1).reverse() };
}

export function deleteRoleHistoryPoint(codexHome: string, batch: string, by: string, dir: string = integrationsDir()): "deleted" | "not_found" | "newest" {
  const tail = readRoleHistoryTail(dir);
  const point = pointsIn(tail, codexHome).find(entry => entry.batch === batch);
  if (point === undefined) return "not_found";
  if (!point.deletable) return "newest";
  appendRoleHistory(dir, tail, [{ tombstone: batch, codexHome, at: new Date().toISOString(), by }],
    tail.rows.map(row => row.codexHome === codexHome && row.batch === batch ? { ...row, retired: true } : row));
  return "deleted";
}
