import type { OpenRouterEndpointSummary, OpenRouterProviderRouting } from "../../../src/providers/openrouter-routing-contract";

export type { OpenRouterEndpointSummary, OpenRouterProviderRouting };

export type OpenRouterRoutingMode = "prefer" | "strict" | "only";
export type OpenRouterEndpointSort = "input" | "cache" | "output";

interface OpenRouterRoutingDraft {
  /** Endpoint tags in priority order. */
  selected: string[];
  mode: OpenRouterRoutingMode;
}

export function routingToDraft(preference: OpenRouterProviderRouting | undefined): OpenRouterRoutingDraft {
  if (preference?.order && preference.order.length > 0) {
    return { selected: [...preference.order], mode: preference.allowFallbacks === false ? "strict" : "prefer" };
  }
  if (preference?.only && preference.only.length > 0) return { selected: [...preference.only], mode: "only" };
  return { selected: [], mode: "prefer" };
}

export function draftToRouting(draft: OpenRouterRoutingDraft): OpenRouterProviderRouting {
  const tags = draft.selected.filter((tag, index) => tag.trim() && draft.selected.indexOf(tag) === index);
  if (draft.mode === "only") return { only: tags };
  return { order: tags, allowFallbacks: draft.mode === "prefer" };
}

export function isPanelRouting(preference: OpenRouterProviderRouting): boolean {
  const order = preference.order ?? [];
  const only = preference.only ?? [];
  if (order.length > 0) return only.length === 0;
  return only.length > 0 && preference.allowFallbacks !== false;
}

/** The stored preference as one line of JSON with spaces, so a long rule can wrap in its row. */
export function routingAsText(preference: OpenRouterProviderRouting): string {
  return JSON.stringify(preference, null, 1).replace(/\s*\n\s*/g, " ");
}

/** Move one tag by `delta` positions, clamped to the list. */
export function moveTag(selected: readonly string[], tag: string, delta: -1 | 1): string[] {
  const from = selected.indexOf(tag);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= selected.length) return [...selected];
  const next = [...selected];
  next.splice(from, 1);
  next.splice(to, 0, tag);
  return next;
}

export function toggleTag(selected: readonly string[], tag: string): string[] {
  return selected.includes(tag) ? selected.filter(item => item !== tag) : [...selected, tag];
}

function priceOf(endpoint: OpenRouterEndpointSummary, sort: OpenRouterEndpointSort): number | undefined {
  if (sort === "cache") return endpoint.cacheReadPerMillion;
  if (sort === "output") return endpoint.outputPerMillion;
  return endpoint.inputPerMillion;
}

/** Cheapest first for the chosen price; unpriced endpoints last; ties by tag for a stable table. */
export function sortEndpoints(
  endpoints: readonly OpenRouterEndpointSummary[],
  sort: OpenRouterEndpointSort,
): OpenRouterEndpointSummary[] {
  return endpoints.toSorted((a, b) => {
    const pa = priceOf(a, sort);
    const pb = priceOf(b, sort);
    if (pa === undefined && pb !== undefined) return 1;
    if (pb === undefined && pa !== undefined) return -1;
    if (pa !== undefined && pb !== undefined && pa !== pb) return pa - pb;
    return a.tag.localeCompare(b.tag);
  });
}

/** USD per million tokens with enough digits to tell cheap cache prices apart. */
export function formatPerMillion(value: number | undefined): string {
  if (value === undefined) return "—";
  const digits = value === 0 ? 0 : value < 0.01 ? 4 : value < 1 ? 3 : 2;
  return `$${value.toFixed(digits).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")}`;
}

/** Model ids that already have their own rule, sorted for a stable list. */
export function routedModelIds(rules: Record<string, OpenRouterProviderRouting> | undefined): string[] {
  return Object.keys(rules ?? {}).sort((a, b) => a.localeCompare(b));
}

/** The lowest listed price per column, so the table can emphasize it without colour. */
export function cheapestPrices(
  endpoints: readonly OpenRouterEndpointSummary[],
): Partial<Record<OpenRouterEndpointSort, number>> {
  const lowest: Partial<Record<OpenRouterEndpointSort, number>> = {};
  for (const sort of ["input", "cache", "output"] as const) {
    for (const endpoint of endpoints) {
      const price = priceOf(endpoint, sort);
      if (price !== undefined && (lowest[sort] === undefined || price < lowest[sort]!)) lowest[sort] = price;
    }
  }
  return lowest;
}

/** A row's layout box on the list axis, ignoring transforms. */
interface ReorderBox {
  top: number;
  bottom: number;
}

export function shouldReorder(dragged: ReorderBox, offset: number, direction: 1 | -1, neighbour: ReorderBox): boolean {
  const neighbourCentre = (neighbour.top + neighbour.bottom) / 2;
  return direction === 1
    ? dragged.bottom + offset > neighbourCentre
    : dragged.top + offset < neighbourCentre;
}
