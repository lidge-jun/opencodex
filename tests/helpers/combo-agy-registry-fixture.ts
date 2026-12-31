import type { AgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import { comboAgyRegistryRuntime } from "../../src/task-delegation-combo/combo-agy-registry-runtime";
import { admitAgyPrompt } from "../../src/task-delegation-combo/combo-agy-session-registry";

export function setComboAgySessionPoolForTests(pool: AgyDelegationSessionPool | undefined): void {
  comboAgyRegistryRuntime.pool = pool;
}

export function resetComboAgySessionRegistryForTests(): void {
  comboAgyRegistryRuntime.activeLanes.clear();
  comboAgyRegistryRuntime.inFlight.clear();
  comboAgyRegistryRuntime.creating.clear();
  comboAgyRegistryRuntime.deferredRetirements.clear();
  comboAgyRegistryRuntime.pool = undefined;
}

export function markLaneSwitchedToAgy(lane: string | undefined, owner: string, _now = Date.now()): boolean {
  return admitAgyPrompt(lane, owner, () => true) === "ok";
}
