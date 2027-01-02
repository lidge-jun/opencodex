import { getConfigDir } from "../config/config-dir";
import type { EngineBlocker, EngineSelection, EngineSelectionResponse } from "../generated/contracts";
import { homeLeaseSnapshot } from "./home-lease";
import { HOME_LOCK_UNSUPPORTED, readHomeLeaseDescriptor } from "./home-lease-descriptor";

export type { EngineBlocker, EngineSelection };

/** One decision for the entire proxy. No provider or client can opt into another engine. */
export function resolveEngineSelection(requested = "ts", lockBlocked = false): EngineSelection {
  const blockers: EngineBlocker[] = [];
  if (requested !== "ts") {
    blockers.push(requested === "rust"
      ? { kind: "version", id: "rust-engine", message: "Rust is unavailable in this version. The proxy uses TypeScript." }
      : { kind: "version", id: "unknown-engine", message: "This version does not recognize the requested engine. The proxy uses TypeScript." });
  }
  if (lockBlocked) {
    blockers.push({ kind: "home", id: HOME_LOCK_UNSUPPORTED, message: "OpenCodex cannot lock this home. Engine changes are blocked." });
  }
  return { requested, engine: "ts", blockers };
}

/** A separate CLI cannot see the listener's in-process lease. The descriptor only adds a veto. */
export function localEngineSelection(requested?: string, configDir = getConfigDir()): EngineSelection {
  const descriptor = readHomeLeaseDescriptor(configDir);
  // A clean release retains the epoch on filesystems without locks. The next writer
  // must try the lock again and check its own lease before changing the engine.
  const restriction = homeLeaseSnapshot(configDir).engineSwitchBlocked
    ?? (descriptor?.released === true ? undefined : descriptor?.engineSwitchBlocked);
  return resolveEngineSelection(requested, restriction === HOME_LOCK_UNSUPPORTED);
}

export function engineRefusal(
  engineSelection: EngineSelection,
): (EngineSelectionResponse & { ok: false; code: string; error: string }) | null {
  if (!engineSelection.blockers.length) return null;
  return { ok: false, code: "engine_blocked", error: "Engine change blocked. Configuration was not changed.", engineSelection };
}
