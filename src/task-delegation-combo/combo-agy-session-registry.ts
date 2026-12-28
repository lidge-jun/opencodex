/**
 * Bounded process-local registry linking Responses session lanes to active
 * Antigravity (`agy acp --sandbox`) task-delegation sessions.
 *
 * Also tracks which lanes have switched to AGY so `gpt-compaction-routing.ts`
 * enforces `openai/gpt-6-luna`-only auto-compaction on those lanes without
 * affecting unrelated non-AGY combos.
 */
import { createHash } from "node:crypto";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigDir } from "../config/config-dir";
import { createAgyDelegationSessionPool, type AgyDelegationSessionPool } from "./agy-session-pool";
import type { AgyDelegationExecutionMode } from "../agy-delegation/types";

export interface ComboAgyLaneEntry {
  lane: string;
  comboId: string;
  provider: string;
  model: string;
  delegationSessionId: string;
  workspacePath: string;
  ownerPrincipal: string;
  executionMode: AgyDelegationExecutionMode;
  lastResponseId?: string;
  updatedAt: number;
}

const LANE_CAPACITY = 256;
const LANE_TTL_MS = 30 * 60 * 1_000;

const activeLanes = new Map<string, ComboAgyLaneEntry>();
const inFlight = new Set<ComboAgyLaneEntry>();
const creating = new Set<string>();

// Pin an admitted follow-up against idle expiry, never against explicit replacement.
// A fresh prompt reserves publication until its result can supply a session ID.
export function claimComboAgyLane(
  lane: string, comboId: string, owner: string, followup?: ComboAgyLaneEntry, prior?: ComboAgyLaneEntry,
): (() => void) | undefined {
  const key = laneMapKey(lane, comboId, owner);
  if (creating.has(key)) return;
  const current = lookupComboAgyLane(lane, comboId, owner);
  if (followup) {
    if (current !== followup || inFlight.has(followup)) return;
    inFlight.add(followup);
    return () => {
      inFlight.delete(followup);
      // Start the idle interval when the turn settles, including a pre-send refusal.
      if (activeLanes.get(key) === followup) followup.updatedAt = Date.now();
    };
  }
  if (current?.delegationSessionId !== prior?.delegationSessionId) return;
  creating.add(key);
  return () => { creating.delete(key); };
}

let sharedPool: AgyDelegationSessionPool | undefined;

function laneMapKey(lane: string, comboId: string, ownerPrincipal: string): string {
  return `${lane}\0${comboId}\0${ownerPrincipal}`;
}

function switchedLaneMarkerPath(lane: string, ownerPrincipal: string): string {
  const key = createHash("sha256").update(JSON.stringify([lane, ownerPrincipal])).digest("hex");
  return join(getConfigDir(), "agy-switched-lanes", `${key}.marker`);
}

function sweepExpired(now: number): void {
  for (const [key, entry] of activeLanes) {
    if (!inFlight.has(entry) && now - entry.updatedAt >= LANE_TTL_MS) {
      activeLanes.delete(key);
    }
  }
}

export function getComboAgySessionPool(): AgyDelegationSessionPool {
  sharedPool ??= createAgyDelegationSessionPool();
  return sharedPool;
}

export function setComboAgySessionPoolForTests(pool: AgyDelegationSessionPool | undefined): void {
  sharedPool = pool;
}

export function lookupComboAgyLane(
  lane: string | undefined,
  comboId: string,
  ownerPrincipal: string,
  now = Date.now(),
): ComboAgyLaneEntry | undefined {
  if (!lane || !comboId) return undefined;
  const key = laneMapKey(lane, comboId, ownerPrincipal);
  const entry = activeLanes.get(key);
  if (!entry) return undefined;
  if (!inFlight.has(entry) && now - entry.updatedAt >= LANE_TTL_MS) {
    activeLanes.delete(key);
    return undefined;
  }
  return entry;
}

export function rememberComboAgyLane(entry: Omit<ComboAgyLaneEntry, "updatedAt">, now = Date.now()): void {
  if (!entry.lane || !entry.comboId || !entry.delegationSessionId) return;
  sweepExpired(now);
  const key = laneMapKey(entry.lane, entry.comboId, entry.ownerPrincipal);
  activeLanes.delete(key);
  activeLanes.set(key, { ...entry, updatedAt: now });
  while (activeLanes.size > LANE_CAPACITY) {
    const oldest = [...activeLanes].find(([, value]) => !inFlight.has(value))?.[0];
    if (oldest === undefined || oldest === key) break;
    activeLanes.delete(oldest);
  }
  markLaneSwitchedToAgy(entry.lane, entry.ownerPrincipal, now);
}

export function forgetComboAgyLane(lane: string | undefined, comboId?: string, ownerPrincipal?: string): void {
  if (!lane) return;
  if (comboId && ownerPrincipal !== undefined) {
    activeLanes.delete(laneMapKey(lane, comboId, ownerPrincipal));
    return;
  }
  const prefix = comboId ? `${lane}\0${comboId}\0` : `${lane}\0`;
  for (const key of activeLanes.keys()) {
    if (key.startsWith(prefix)) activeLanes.delete(key);
  }
}

/** A late response must not discard a binding created by another turn. */
export function retireComboAgyLane(prior: ComboAgyLaneEntry): void {
  const { lane, comboId, ownerPrincipal, delegationSessionId } = prior;
  if (lookupComboAgyLane(lane, comboId, ownerPrincipal)?.delegationSessionId !== delegationSessionId) return;
  forgetComboAgyLane(lane, comboId, ownerPrincipal);
  void getComboAgySessionPool().reclaimIdle(delegationSessionId);
}

export function markLaneSwitchedToAgy(lane: string | undefined, ownerPrincipal: string, _now = Date.now()): boolean {
  if (!lane) return true;
  if (!ownerPrincipal) return false;
  try {
    const marker = switchedLaneMarkerPath(lane, ownerPrincipal);
    mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      return statSync(marker).isFile();
    }
    return true;
  } catch {
    return false;
  }
}

export function isLaneSwitchedToAgy(lane: string | undefined, ownerPrincipal: string | undefined, _now = Date.now()): boolean {
  if (!lane || !ownerPrincipal) return false;
  try {
    return statSync(switchedLaneMarkerPath(lane, ownerPrincipal), { throwIfNoEntry: false }) !== undefined;
  } catch {
    // An unreadable history must not silently permit a non-Luna automatic compact.
    return true;
  }
}

export function resetComboAgySessionRegistryForTests(): void {
  activeLanes.clear();
  inFlight.clear();
  creating.clear();
  sharedPool = undefined;
}
