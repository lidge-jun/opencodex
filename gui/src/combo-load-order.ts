import type { ComboItem } from "./combo-workspace-data";
import type { ModelOption, ProviderOption } from "./components/combo-workspace-types";

export type CachedCombosPage = {
  combos: ComboItem[];
  combosPayloadValid: boolean;
  /** Sent with each combo write. The proxy refuses a write that is older than the last verified reload. */
  writeFence?: string;
  providers: ProviderOption[];
  accountNamespaces?: string[];
  models: ModelOption[];
  capabilityModels?: ModelOption[];
  cataloguedComboIds: string[];
  hiddenModels?: string[];
  routingRevision?: string;
};

export function workspaceRoutingOptions(data?: CachedCombosPage | null) {
  return { routingRevision: data?.routingRevision, accountNamespaces: data?.accountNamespaces };
}

export function accountNamespacesOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];
}

interface ComboLoadOrder {
  started: number;
  authoritative: number;
  superseded: number;
  failed: number;
  accepted: number;
  written: number;
  /** The rows of the accepted load. */
  rows: CachedCombosPage | null;
}

const orders = new WeakMap<Window, Map<string, ComboLoadOrder>>();

export function comboLoadOrder(key: string): ComboLoadOrder {
  const byKey = orders.get(window) ?? new Map<string, ComboLoadOrder>();
  orders.set(window, byKey);
  const order = byKey.get(key)
    ?? { started: 0, authoritative: 0, superseded: 0, failed: 0, accepted: 0, written: 0, rows: null };
  byKey.set(key, order);
  return order;
}
