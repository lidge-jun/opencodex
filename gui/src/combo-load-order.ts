import type { ComboItem } from "./combo-workspace-data";
import type { ModelOption, ProviderOption } from "./components/combo-workspace-types";

export type CachedCombosPage = {
  combos: ComboItem[];
  combosPayloadValid: boolean;
  /** Sent with each combo write. The proxy refuses a write that is older than the last verified reload. */
  writeFence?: string;
  providers: ProviderOption[];
  models: ModelOption[];
  capabilityModels?: ModelOption[];
  cataloguedComboIds: string[];
  hiddenModels?: string[];
  routingRevision?: string;
};

/**
 * The order of the combo loads of one window, per workspace.
 *
 * Loads are numbered as they start. Rows of loads up to "superseded" never reach the page: a verified
 * reload supersedes every load it overlapped once it commits, and so does a combo write once it settles.
 * Among the others, a load that started before the accepted one is too old. The order is kept outside the
 * page component, because a load or a write of a closed page can end after the page was opened again.
 */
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
