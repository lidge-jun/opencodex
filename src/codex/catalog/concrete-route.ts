/**
 * Core-owned slot through which catalog derivation asks the router for a combo member's concrete
 * dispatch destination.
 *
 * Catalog code is loaded by the Remote Link Child and Hub client runtimes, which must have no
 * load-time path to provider dispatch (tests/clients/client-home-unreachable.test.ts). Importing
 * src/router.ts here would pull the router into those runtimes, so src/router.ts registers
 * routeConcreteModel into this slot when it loads instead. A serving process has always loaded
 * the router, so its catalog gathers resolve synchronously. A process that has not (the `ocx`
 * catalog writers, for example) loads it on demand through loadConcreteRouteResolver, a deferred
 * edge that runs only when a gather actually has Combo members to resolve.
 */
import type { RouteResult } from "../../router";
import type { OcxConfig } from "../../types";

export type ConcreteRouteResolver = (config: OcxConfig, modelId: string) => RouteResult;

let resolver: ConcreteRouteResolver | null = null;

export function registerConcreteRouteResolver(next: ConcreteRouteResolver): void {
  resolver = next;
}

export function hasConcreteRouteResolver(): boolean {
  return resolver !== null;
}

/** Load the router so it registers itself. Check hasConcreteRouteResolver first to avoid a yield. */
export async function loadConcreteRouteResolver(): Promise<void> {
  await import("../../router");
}

/** Resolve through the registered router; throws when no router has been loaded in this process. */
export function resolveConcreteRoute(config: OcxConfig, modelId: string): RouteResult {
  if (!resolver) throw new Error("concrete route resolver is not registered");
  return resolver(config, modelId);
}
