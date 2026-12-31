export const FAMILIES = ["opus", "fable", "sonnet", "haiku"] as const;
export type Family = typeof FAMILIES[number];

interface Assignment {
  family: Family;
  alias: string;
}

export interface DesktopProfile {
  version: 1;
  assignments: Record<string, Assignment>;
  defaults: Record<Family, string | null>;
  appliedFingerprint?: string;
  appliedAt?: string;
}

interface RoleModel {
  route: string;
  label: string;
  available: boolean;
}

export function assignFamily(profile: DesktopProfile, route: string, family: Family, makeDefault: boolean): DesktopProfile {
  const previous = profile.assignments[route];
  if (!previous) return profile;
  if (previous.family === family) {
    if (!makeDefault || profile.defaults[family] === route) return profile;
    return { ...profile, defaults: { ...profile.defaults, [family]: route } };
  }
  const assignments = { ...profile.assignments, [route]: { ...previous, family } };
  const defaults = { ...profile.defaults };
  if (defaults[previous.family] === route) {
    defaults[previous.family] = Object.keys(assignments)
      .filter(key => key !== route && assignments[key]!.family === previous.family)
      .sort()[0] ?? null;
  }
  if (makeDefault || defaults[family] === null) defaults[family] = route;
  return { ...profile, assignments, defaults };
}

/** Stored default when it is an available member, else the first available member (sorted). */
export function effectiveFamilyDefaults(models: readonly RoleModel[], profile: DesktopProfile): Record<Family, string | null> {
  const activeByFamily = Object.fromEntries(FAMILIES.map(family => [family, [] as string[]])) as Record<Family, string[]>;
  for (const model of models) {
    if (model.available) activeByFamily[profile.assignments[model.route]?.family ?? "opus"].push(model.route);
  }
  const result = {} as Record<Family, string | null>;
  for (const family of FAMILIES) {
    const active = activeByFamily[family].toSorted();
    const stored = profile.defaults[family];
    result[family] = stored && active.includes(stored) ? stored : (active[0] ?? null);
  }
  return result;
}

/** How many assignments a family holds, available or not. */
export function familySize(models: readonly RoleModel[], profile: DesktopProfile, family: Family): number {
  return models.filter(model => (profile.assignments[model.route]?.family ?? "opus") === family).length;
}

export function roleValue(profile: DesktopProfile, effective: Record<Family, string | null>, family: Family): string {
  return profile.defaults[family] ?? effective[family] ?? "";
}

/** Available routes sorted by label, minus the route the other role holds. */
export function roleOptions(models: readonly RoleModel[], exclude: string | null): RoleModel[] {
  return models
    .filter(model => model.available && model.route !== exclude)
    .sort((a, b) => a.label.localeCompare(b.label) || a.route.localeCompare(b.route));
}

/** The compact list: default first, quick second, the rest by label. A GUI overview only. */
export function roleListOrder<T extends RoleModel>(models: readonly T[], defaultRoute: string | null, quickRoute: string | null): T[] {
  const rank = (route: string) => (route === defaultRoute ? 0 : route === quickRoute ? 1 : 2);
  return models.toSorted((a, b) => rank(a.route) - rank(b.route) || a.label.localeCompare(b.label) || a.route.localeCompare(b.route));
}

export function removableUnavailableRoutes(models: readonly RoleModel[], profile: DesktopProfile): string[] {
  return models.filter(model => !model.available && profile.assignments[model.route]).map(model => model.route);
}

export function removalRoutes(profile: DesktopProfile, routes: readonly string[], models: readonly RoleModel[]): string[] {
  const available = new Set(models.filter(model => model.available).map(model => model.route));
  const dropped = new Set(routes.filter(route => profile.assignments[route] && !available.has(route)));
  for (const family of FAMILIES) {
    const current = profile.defaults[family];
    if (current === null || !dropped.has(current)) continue;
    const rest = Object.keys(profile.assignments)
      .filter(route => profile.assignments[route]!.family === family && !dropped.has(route));
    if (rest.some(route => available.has(route))) continue;
    for (const route of rest) dropped.add(route);
  }
  return [...dropped].sort();
}

export function removeAssignments(profile: DesktopProfile, routes: readonly string[], models?: readonly RoleModel[]): DesktopProfile {
  const available = new Set((models ?? []).filter(model => model.available).map(model => model.route));
  const dropped = new Set(models ? removalRoutes(profile, routes, models) : routes.filter(route => profile.assignments[route]));
  if (dropped.size === 0) return profile;
  const assignments = Object.fromEntries(Object.entries(profile.assignments).filter(([route]) => !dropped.has(route)));
  const defaults = { ...profile.defaults };
  for (const family of FAMILIES) {
    const current = defaults[family];
    if (current === null || !dropped.has(current)) continue;
    const members = Object.keys(assignments).filter(route => assignments[route]!.family === family).sort();
    defaults[family] = members.find(route => available.has(route)) ?? members[0] ?? null;
  }
  return { ...profile, assignments, defaults };
}

export function listedDesktopModels<T extends RoleModel>(models: readonly T[], profile: DesktopProfile): T[] {
  return models.filter(model => model.available || profile.assignments[model.route]);
}
