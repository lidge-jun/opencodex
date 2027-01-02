import { getConfigDir } from "../config/config-dir";
import type { OcxConfig } from "../types";
import {
  evaluateLinkAndOptionalEngineBlockers,
  type EngineBlockerContext,
} from "./engine-blockers/link-and-optional";
import { homeLeaseSnapshot } from "./home-lease";
import { HOME_LOCK_UNSUPPORTED, readHomeLeaseDescriptor } from "./home-lease-descriptor";

export interface EngineBlocker {
  kind: "version" | "home" | "provider" | "feature";
  id: string;
  message: string;
}

export interface EngineSelection {
  requested: string;
  engine: "ts";
  blockers: EngineBlocker[];
}

type EngineBlockerEvaluator = (context: EngineBlockerContext) => readonly EngineBlocker[];

const RUST_ENGINE_BLOCKER_EVALUATORS: readonly EngineBlockerEvaluator[] = [
  evaluateLinkAndOptionalEngineBlockers,
];

/** One decision for the entire proxy. No provider or client can opt into another engine. */
export function resolveEngineSelection(
  requested = "ts",
  lockBlocked = false,
  context?: EngineBlockerContext,
): EngineSelection {
  const blockers: EngineBlocker[] = [];
  if (requested !== "ts") {
    blockers.push(requested === "rust"
      ? { kind: "version", id: "rust-engine", message: "Rust is unavailable in this version. The proxy uses TypeScript." }
      : { kind: "version", id: "unknown-engine", message: "This version does not recognize the requested engine. The proxy uses TypeScript." });
  }
  if (lockBlocked) {
    blockers.push({ kind: "home", id: HOME_LOCK_UNSUPPORTED, message: "OpenCodex cannot lock this home. Engine changes are blocked." });
  }
  if (requested === "rust" && context) {
    const seen = new Set(blockers.map(blocker => `${blocker.kind}/${blocker.id}`));
    for (const evaluate of RUST_ENGINE_BLOCKER_EVALUATORS) {
      for (const blocker of evaluate(context)) {
        const key = `${blocker.kind}/${blocker.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        blockers.push(blocker);
      }
    }
  }
  return { requested, engine: "ts", blockers };
}

/** A separate CLI cannot see the listener's in-process lease. The descriptor only adds a veto. */
export function localEngineSelection(
  requested?: string,
  configDir = getConfigDir(),
  config?: Partial<OcxConfig> | null,
  env?: Record<string, string | undefined>,
): EngineSelection {
  const descriptor = readHomeLeaseDescriptor(configDir);
  // A clean release retains the epoch on filesystems without locks. The next writer
  // must try the lock again and check its own lease before changing the engine.
  const restriction = homeLeaseSnapshot(configDir).engineSwitchBlocked
    ?? (descriptor?.released === true ? undefined : descriptor?.engineSwitchBlocked);
  return resolveEngineSelection(requested, restriction === HOME_LOCK_UNSUPPORTED, {
    config,
    configDir,
    env,
  });
}

export function engineRefusal(engineSelection: EngineSelection) {
  if (!engineSelection.blockers.length) return null;
  return { ok: false, code: "engine_blocked", error: "Engine change blocked. Configuration was not changed.", engineSelection };
}
