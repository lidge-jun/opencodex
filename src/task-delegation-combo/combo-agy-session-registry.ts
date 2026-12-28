/**
 * Bounded process-local registry linking Responses session lanes to active
 * Antigravity (`agy acp --sandbox`) task-delegation sessions.
 *
 * Also tracks which lanes have switched to AGY so `gpt-compaction-routing.ts`
 * enforces `openai/gpt-6-luna`-only auto-compaction on those lanes without
 * affecting unrelated non-AGY combos.
 */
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
const SWITCHED_LANE_CAPACITY = 512;
const LANE_TTL_MS = 30 * 60 * 1_000;

const activeLanes = new Map<string, ComboAgyLaneEntry>();
const switchedToAgyLanes = new Map<string, number>();
let sharedPool: AgyDelegationSessionPool | undefined;

function laneMapKey(lane: string, comboId: string, ownerPrincipal: string): string {
  return `${lane}\0${comboId}\0${ownerPrincipal}`;
}

function switchedLaneKey(lane: string, ownerPrincipal: string): string {
  return `${lane}\0${ownerPrincipal}`;
}

function sweepExpired(now: number): void {
  for (const [key, entry] of activeLanes) {
    if (now - entry.updatedAt >= LANE_TTL_MS) {
      activeLanes.delete(key);
    }
  }
  for (const [lane, at] of switchedToAgyLanes) {
    if (now - at >= LANE_TTL_MS) {
      switchedToAgyLanes.delete(lane);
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
  if (now - entry.updatedAt >= LANE_TTL_MS) {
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
    const oldest = activeLanes.keys().next().value;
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
  if (lookupComboAgyLane(lane, comboId, ownerPrincipal) !== prior) return;
  forgetComboAgyLane(lane, comboId, ownerPrincipal);
  void getComboAgySessionPool().reclaimIdle(delegationSessionId);
}

export function markLaneSwitchedToAgy(lane: string | undefined, ownerPrincipal: string, now = Date.now()): void {
  if (!lane || !ownerPrincipal) return;
  const key = switchedLaneKey(lane, ownerPrincipal);
  switchedToAgyLanes.delete(key);
  switchedToAgyLanes.set(key, now);
  while (switchedToAgyLanes.size > SWITCHED_LANE_CAPACITY) {
    const oldest = switchedToAgyLanes.keys().next().value;
    if (oldest === undefined || oldest === key) break;
    switchedToAgyLanes.delete(oldest);
  }
}

export function isLaneSwitchedToAgy(lane: string | undefined, ownerPrincipal: string | undefined, now = Date.now()): boolean {
  if (!lane || !ownerPrincipal) return false;
  const key = switchedLaneKey(lane, ownerPrincipal);
  const at = switchedToAgyLanes.get(key);
  if (at === undefined) return false;
  if (now - at >= LANE_TTL_MS) {
    switchedToAgyLanes.delete(key);
    return false;
  }
  return true;
}

export function resetComboAgySessionRegistryForTests(): void {
  activeLanes.clear();
  switchedToAgyLanes.clear();
  sharedPool = undefined;
}
