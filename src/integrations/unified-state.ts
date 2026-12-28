/**
 * The presentation contract shared by every client integration surface.
 *
 * The file writer keeps its more detailed safety classifier internally. This
 * projection is the only status vocabulary exposed to callers, so a dashboard,
 * CLI, or route-intent summary cannot invent a client-specific state name.
 */
export const UNIFIED_INTEGRATION_STATES = [
  "off",
  "on",
  "modified",
  "conflict",
  "recovering",
  "unavailable",
] as const;

export type UnifiedIntegrationState = (typeof UNIFIED_INTEGRATION_STATES)[number];

export type IntegrationSafetyState = "absent" | "current" | "stale" | "conflict" | "unsafe";

export interface UnifiedIntegrationStateInput {
  safetyState: IntegrationSafetyState;
  installed: boolean;
  pending: boolean;
}

/**
 * Map detailed local evidence to the stable six-state status contract.
 *
 * A pending journal always wins because the operator needs to settle the
 * interrupted operation before trusting either the file or its ownership
 * record. Installation and read/write safety are then collapsed into one
 * unavailable state. The remaining values retain the writer's ordering.
 */
export function unifiedIntegrationState(input: UnifiedIntegrationStateInput): UnifiedIntegrationState {
  if (input.pending) return "recovering";
  if (!input.installed || input.safetyState === "unsafe") return "unavailable";
  if (input.safetyState === "conflict") return "conflict";
  if (input.safetyState === "stale") return "modified";
  if (input.safetyState === "current") return "on";
  return "off";
}

export function isUnifiedIntegrationState(value: unknown): value is UnifiedIntegrationState {
  return typeof value === "string" && (UNIFIED_INTEGRATION_STATES as readonly string[]).includes(value);
}
