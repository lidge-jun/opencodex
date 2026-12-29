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

export function resolveConcreteRoute(config: OcxConfig, modelId: string): RouteResult {
  if (!resolver) throw new Error("concrete route resolver is not registered");
  return resolver(config, modelId);
}
