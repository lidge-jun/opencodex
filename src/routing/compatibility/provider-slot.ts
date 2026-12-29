/** Slot for the optional compatibility-evidence provider. */
import type { OcxConfig } from "../../types";
import type { NormalizedRoutingProfile } from "../profile";
import type { CandidateCompatibilityEvidence } from "./types";

/** Options the core assembler can supply without knowing anything Lab-specific. */
export interface CoreEvidenceOptions {
  configDir?: string;
  routedProviderConfig: (providerName: string, provider: import("../../types").OcxProviderConfig)
    => import("../../types").OcxProviderConfig;
}

/** Produce compatibility evidence per candidate, keyed `provider/model`. */
export type CompatibilityEvidenceProvider = (
  config: OcxConfig,
  profile: NormalizedRoutingProfile,
  policy: NonNullable<NormalizedRoutingProfile["compatibility"]>,
  options: CoreEvidenceOptions,
) => Map<string, CandidateCompatibilityEvidence>;

let provider: CompatibilityEvidenceProvider | null = null;

/** Install the provider. Returns a detach function. */
export function setCompatibilityEvidenceProvider(next: CompatibilityEvidenceProvider): () => void {
  provider = next;
  return () => {
    if (provider === next) provider = null;
  };
}

/** The installed provider, or null when no optional subsystem is active. */
export function resolveCompatibilityEvidenceProvider(): CompatibilityEvidenceProvider | null {
  return provider;
}

/** Test-only reset. */
export function resetCompatibilityEvidenceProviderForTests(): void {
  provider = null;
}
