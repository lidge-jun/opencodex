import { readFileSync, statSync } from "node:fs";
import type { ResponseSpillRef } from "../spill-store";
import type { StoredResponseState } from "../state";
import { applyDeltaJournalSpillReferences } from "./delta-journal";

/**
 * File names still owned by the in-memory store: live "spill" stubs plus
 * superseded generations queued for unlink only after a durable snapshot
 * (pendingSpillUnlinks — see replaceSpillEntryAtomically in state.ts).
 */
export function collectReferencedSpillFileNames(
  states: Iterable<StoredResponseState>,
  pendingUnlinks: Iterable<ResponseSpillRef>,
): Set<string> {
  const referenced = new Set<string>();
  for (const state of states) {
    if (state.kind === "spill") referenced.add(state.spill.fileName);
  }
  for (const ref of pendingUnlinks) referenced.add(ref.fileName);
  return referenced;
}

/**
 * File names a restart would re-own: "spill" stubs inside the persisted
 * snapshot and any matching uncompacted delta journal. This is the only ownership
 * evidence a separate process (ocx doctor) can see, and it stays authoritative
 * in-process too — a restart reloads the snapshot + journal before dropping anything.
 */
export function snapshotReferencedSpillFileNames(path: string, maxBytes: number): Set<string> {
  const byId = new Map<string, string>();
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > maxBytes) return new Set();
    const rawBytes = readFileSync(path);
    const raw = JSON.parse(rawBytes.toString("utf-8")) as { version?: unknown; states?: unknown };
    if ((raw.version !== 1 && raw.version !== 2) || !Array.isArray(raw.states)) return new Set();
    for (const entry of raw.states) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") continue;
      const value = entry[1] as { kind?: unknown; spill?: { fileName?: unknown } };
      if (value?.kind === "spill" && typeof value.spill?.fileName === "string") {
        byId.set(entry[0], value.spill.fileName);
      }
    }
    applyDeltaJournalSpillReferences(path, rawBytes, byId);
  } catch {
    /* missing or corrupt snapshot: nothing is referenced */
  }
  return new Set(byId.values());
}
