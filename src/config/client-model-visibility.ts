/**
 * Per-client model visibility (#7702, #9848): narrows which globally available models a
 * specific client lists without changing provider-wide `disabledModels` or inbound routing.
 *
 * - unset: every globally visible model is listed.
 * - `exclude`: every globally visible model except `routes`; newly discovered models are listed.
 * - `include`: only `routes`; newly discovered models stay hidden until selected.
 */
import * as z from "zod/v4";
import { COMBO_NAMESPACE } from "../combos/types";
import { hasRoutedSlug, routedSlug } from "../providers/slug-codec";
import type { OcxClientModelVisibility } from "../types";

export type ClientModelVisibility = OcxClientModelVisibility;

export const CLIENT_VISIBILITY_MODES = ["include", "exclude"] as const;
/** Bounded so a hand-edited config cannot grow the per-write set without limit. */
export const MAX_CLIENT_VISIBILITY_ROUTES = 5000;

export class ClientModelVisibilityError extends Error {
  constructor(message: string, readonly path = "modelVisibility") {
    super(`${path}: ${message}`);
    this.name = "ClientModelVisibilityError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Valid client-visibility route token (`provider/model`, `combo/<id>`, or `native/<slug>`). */
export function isClientVisibilityRoute(route: unknown): route is string {
  return typeof route === "string"
    && route.includes("/")
    && !/\s/.test(route)
    && !route.startsWith("/")
    && !route.endsWith("/");
}

export function parseClientModelVisibility(
  value: unknown,
  path = "modelVisibility",
  createError: (message: string, errorPath: string) => Error = (message, errorPath) =>
    new ClientModelVisibilityError(message, errorPath),
): ClientModelVisibility {
  if (!isPlainObject(value)) throw createError("must be an object", path);
  for (const key of Object.keys(value)) {
    if (key !== "mode" && key !== "routes") throw createError(`unknown field "${key}"`, path);
  }
  if (value.mode !== "include" && value.mode !== "exclude") {
    throw createError("must be \"include\" or \"exclude\"", `${path}.mode`);
  }
  if (!Array.isArray(value.routes)) {
    throw createError("must be an array", `${path}.routes`);
  }
  if (value.routes.length > MAX_CLIENT_VISIBILITY_ROUTES) {
    throw createError(`must list at most ${MAX_CLIENT_VISIBILITY_ROUTES} routes`, `${path}.routes`);
  }
  const routes = new Set<string>();
  for (const route of value.routes) {
    if (!isClientVisibilityRoute(route)) {
      throw createError("routes must be provider/model strings", `${path}.routes`);
    }
    routes.add(route);
  }
  return { mode: value.mode, routes: [...routes].sort() };
}

export const clientModelVisibilitySchema = z.object({
  mode: z.enum(CLIENT_VISIBILITY_MODES),
  routes: z.array(z.string()).max(MAX_CLIENT_VISIBILITY_ROUTES).refine(
    routes => routes.every(isClientVisibilityRoute),
    "routes must be provider/model strings",
  ),
}).strict();

export function codexModelVisibilityConfigError(value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  const visibility = value.codexModelVisibility;
  if (visibility === undefined) return null;
  try {
    parseClientModelVisibility(visibility, "codexModelVisibility");
    return null;
  } catch (error) {
    return `schema_invalid: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Whether a surface lists this exact route token under the given visibility (unset lists everything). */
export function clientRouteVisible(
  visibility: ClientModelVisibility | undefined,
  route: string,
): boolean {
  if (!visibility) return true;
  const listed = visibility.routes.includes(route);
  return visibility.mode === "include" ? listed : !listed;
}

/** Same desired list, compared order-insensitively (routes are stored sorted). */
export function sameClientModelVisibility(
  left: ClientModelVisibility | undefined,
  right: ClientModelVisibility | undefined,
): boolean {
  if (!left || !right) return !left && !right;
  return left.mode === right.mode && left.routes.join("\n") === right.routes.join("\n");
}

/** Parse a persisted visibility selection, or undefined when unset or unreadable. */
export function readClientModelVisibility(
  raw: unknown,
  path = "modelVisibility",
): ClientModelVisibility | undefined {
  if (raw === undefined) return undefined;
  try {
    return parseClientModelVisibility(raw, path);
  } catch {
    return undefined;
  }
}

export function readCodexModelVisibility(
  config: { codexModelVisibility?: unknown } | undefined,
): ClientModelVisibility | undefined {
  return readClientModelVisibility(config?.codexModelVisibility, "codexModelVisibility");
}

export function readCliModelVisibility(
  claudeCode: { cliModelVisibility?: unknown } | undefined,
): ClientModelVisibility | undefined {
  return readClientModelVisibility(claudeCode?.cliModelVisibility, "cliModelVisibility");
}

export interface ClientVisibilityCatalogModel {
  provider: string;
  id: string;
  alias?: string;
  nativeAlias?: boolean;
}

/**
 * Whether a routed catalog model is visible under a per-client visibility rule.
 * Accepts raw `provider/id`, Codex-encoded `routedSlug(provider, id)`, and non-native
 * alias slugs (`model.alias`), matching the same tolerant slug rules as `disabledModels`.
 */
export function clientCatalogModelVisible(
  visibility: ClientModelVisibility | undefined,
  model: ClientVisibilityCatalogModel,
  routeSet?: ReadonlySet<string>,
): boolean {
  if (!visibility) return true;
  const routes = routeSet ?? new Set(visibility.routes);
  const nativeAlias = model.provider === COMBO_NAMESPACE && model.nativeAlias === true;
  const publicSlug = model.alias ?? routedSlug(model.provider, model.id);
  const matched = hasRoutedSlug(routes, model.provider, model.id)
    || (model.alias !== undefined && !nativeAlias && routes.has(publicSlug));
  return visibility.mode === "include" ? matched : !matched;
}

export function filterClientVisibleModels<T extends ClientVisibilityCatalogModel>(
  models: readonly T[],
  visibility: ClientModelVisibility | undefined,
): T[] {
  if (!visibility) return [...models];
  const routeSet = new Set(visibility.routes);
  return models.filter(model => clientCatalogModelVisible(visibility, model, routeSet));
}
