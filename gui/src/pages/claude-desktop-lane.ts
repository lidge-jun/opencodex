/** Cards rendered per lane before the pager appears. */
export const LANE_PAGE = 6;
/** Lanes shorter than this need no filter — showing one would be pure noise. */
export const LANE_SEARCH_MIN = 4;

export interface LaneModel {
  route: string;
  label: string;
  available: boolean;
}

interface LaneView<T extends LaneModel> {
  /** True total for this family, unaffected by search — what the lane header must report. */
  total: number;
  /** Whether the filter input is worth showing at all. */
  showSearch: boolean;
  /** Cards to render now. */
  shown: T[];
  /** How many matches remain behind the pager. */
  hidden: number;
  /** The lane has models, but none match the current query. */
  noMatch: boolean;
}

export function laneView<T extends LaneModel>(models: T[], search: string, limit: number): LaneView<T> {
  const query = search.trim().toLowerCase();
  const matched = query
    ? models.filter(model => model.label.toLowerCase().includes(query) || model.route.toLowerCase().includes(query))
    : models;
  // Stable partition: available first, server order preserved inside each half.
  const ordered = matched.toSorted((a, b) => Number(!a.available) - Number(!b.available));
  const shown = ordered.slice(0, limit);
  return {
    total: models.length,
    showSearch: models.length > LANE_SEARCH_MIN,
    shown,
    hidden: ordered.length - shown.length,
    noMatch: models.length > 0 && ordered.length === 0,
  };
}

export function defaultCollapsedFamilies(counts: Readonly<Record<string, number>>): Set<string> {
  return new Set(Object.keys(counts));
}

export function rowStartsOpen(route: string, familyDefault: string | null): boolean {
  return familyDefault !== null && route === familyDefault;
}
