import type { AgyDelegationSessionPool } from "./agy-session-pool";
import type { ComboAgyLaneEntry } from "./combo-agy-session-registry";

export const comboAgyRegistryRuntime: {
  activeLanes: Map<string, ComboAgyLaneEntry>;
  inFlight: Set<ComboAgyLaneEntry>;
  creating: Set<string>;
  deferredRetirements: Map<string, ComboAgyLaneEntry[]>;
  pool?: AgyDelegationSessionPool;
} = {
  activeLanes: new Map(),
  inFlight: new Set(),
  creating: new Set(),
  deferredRetirements: new Map(),
};
