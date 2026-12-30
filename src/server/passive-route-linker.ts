import type { OcxConfig, OcxProviderConfig } from "../types";
import type { InboundWire } from "../providers/registry";

export type PassiveRouteLinker = (
  config: OcxConfig,
  providerName: string,
  modelId: string,
  routed: OcxProviderConfig,
  inboundWire: InboundWire,
  effectiveAdapter?: string,
) => string | null;

let linker: PassiveRouteLinker | null = null;

/** Install the linker. Returns a detach function. */
export function setPassiveRouteLinker(next: PassiveRouteLinker): () => void {
  linker = next;
  return () => {
    // Only detach our own registration: a later activation may have replaced it.
    if (linker === next) linker = null;
  };
}

/**
 * Resolve the attempt identity, or null when no subsystem is active.
 * Never throws: linkage is best-effort metadata and must not affect the request.
 */
export function resolvePassiveRouteSubjectId(
  config: OcxConfig,
  providerName: string,
  modelId: string,
  routed: OcxProviderConfig,
  inboundWire: InboundWire,
  effectiveAdapter?: string,
): string | null {
  if (!linker) return null;
  try {
    return linker(config, providerName, modelId, routed, inboundWire, effectiveAdapter);
  } catch {
    return null;
  }
}

/** True when an optional subsystem has installed a linker. Test/diagnostic use. */
export function hasPassiveRouteLinker(): boolean {
  return linker !== null;
}

/** Test-only reset. */
export function resetPassiveRouteLinkerForTests(): void {
  linker = null;
}
