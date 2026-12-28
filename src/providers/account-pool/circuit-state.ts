// Codex roster reads need only the health store, without the OAuth and quota collectors.
import { getCodexAccountCooldownUntil, getCodexAccountSoftAvoidUntil } from "../../codex/routing/health-store";
import { deriveAccountCircuitStateWithBrain, isOcxWasmBrainEnabled } from "../../lib/ocx-core-brain";

export type PoolCircuitState = "closed" | "open" | "half-open";

/**
 * Derive circuit-breaker state for a single account or API key entry.
 *
 * - `open`: live hard cooldown active (`cooldownUntilMs > now`).
 * - `half-open`: live soft-avoid / degraded recovery hold (`softAvoidUntilMs > now`).
 * - `closed`: no active cooldown hold.
 */
export function deriveAccountCircuitState(input: {
  cooldownUntilMs?: number | null;
  softAvoidUntilMs?: number | null;
  now?: number;
}): PoolCircuitState {
  if (isOcxWasmBrainEnabled()) {
    return deriveAccountCircuitStateWithBrain(input);
  }
  const now = input.now ?? Date.now();
  if (typeof input.cooldownUntilMs === "number" && Number.isFinite(input.cooldownUntilMs) && input.cooldownUntilMs > now) {
    return "open";
  }
  if (typeof input.softAvoidUntilMs === "number" && Number.isFinite(input.softAvoidUntilMs) && input.softAvoidUntilMs > now) {
    return "half-open";
  }
  return "closed";
}

export function codexAccountCircuitState(id: string, now = Date.now()): PoolCircuitState {
  return deriveAccountCircuitState({
    cooldownUntilMs: getCodexAccountCooldownUntil(id, now),
    softAvoidUntilMs: getCodexAccountSoftAvoidUntil(id, now),
    now,
  });
}
