import type { OcxConfig } from "../../types";
import { type AnthropicVisionProvider } from "../../vision";
import { VISION_BACKENDS } from "../../vision/backends";
import {
  modelAcceptsImageInput,
  visionEligibleModelOptions,
  type VisionCandidateModel,
  type VisionModelOption,
  type VisionSidecarBackend,
} from "../../vision/eligibility";
import { pickerVisibleSidecarCandidates } from "../../sidecar/candidates";
import { sidecarOptionsAuth } from "./web-search-sidecar-options";

// Backends whose executor could actually run (#2188 roadmap 170): openai forward, anthropic OAuth,
// xai OAuth, Antigravity OAuth — resolved by the VISION_BACKENDS descriptor table so this module and
// the options path cannot drift on what "active" means.
export function enabledVisionBackends(
  config: OcxConfig,
  anthropicSidecar: AnthropicVisionProvider | undefined,
): VisionSidecarBackend[] {
  const auth = sidecarOptionsAuth(config, config.visionSidecar?.anthropicInstance);
  // Preserve the caller's resolution for the anthropic side: the descriptor
  // reads the shared auth module, but a caller that already resolved "no
  // executor" must not see anthropic options it cannot dispatch. The filter
  // applies to the ACTIVE set only — the fresh-install fallback below stays
  // both universal sides, exactly the pre-widening behavior (test 6 pins it).
  const active = VISION_BACKENDS
    .filter(descriptor => descriptor.isActive(auth, config))
    .map(descriptor => descriptor.backend)
    .filter(backend => backend !== "anthropic" || anthropicSidecar !== undefined);
  // "routed" is active by construction, so the fresh-install fallback keys on
  // the UNIVERSAL sides: when neither resolves, both are offered so the picker
  // stays populated (permissive-unknown rule; test 6 pins it).
  if (!active.includes("openai") && !active.includes("anthropic")) {
    return ["openai", ...(config.visionSidecar?.anthropicInstance ? [] : ["anthropic" as const]), ...active];
  }
  return active;
}

export async function visionCandidateRows(config: OcxConfig): Promise<VisionCandidateModel[]> {
  const auth = sidecarOptionsAuth(config, config.visionSidecar?.anthropicInstance);
  const all = await pickerVisibleSidecarCandidates(config, auth);
  return all.map(candidate => ({
    provider: candidate.provider,
    id: candidate.id,
    ...(candidate.inputModalities ? { inputModalities: candidate.inputModalities } : {}),
    ...(candidate.native ? { native: true } : {}),
  }));
}

export function visionModelOptionsFrom(
  config: OcxConfig,
  candidates: readonly VisionCandidateModel[],
  anthropicSidecar: AnthropicVisionProvider | undefined,
): VisionModelOption[] {
  return visionEligibleModelOptions(
    config,
    candidates,
    enabledVisionBackends(config, anthropicSidecar),
    anthropicSidecar?.providerName,
  );
}

/** Convenience for read paths that have no candidate list in hand yet. */
export async function visionModelOptionsFor(
  config: OcxConfig,
  anthropicSidecar: AnthropicVisionProvider | undefined,
): Promise<VisionModelOption[]> {
  return visionModelOptionsFrom(config, await visionCandidateRows(config), anthropicSidecar);
}

/** Can we PROVE the requested describer is blind? */
export function visionDescriberIsProvablyBlind(
  config: OcxConfig,
  requested: string,
  candidates: readonly VisionCandidateModel[],
  backendHint: VisionSidecarBackend | undefined,
): boolean {
  // Catalog rows can carry operator-authored modalities. A positive claim from one
  // must not hide another row or canonical metadata that proves this id is blind.
  if (candidates.some(candidate => candidate.id === requested
    && modelAcceptsImageInput(config, candidate) === false)) return true;

  // Namespaced routed id: the provider is named, probe it directly (config
  // row enrichment + its metadata family both flow through the predicate).
  const sep = requested.indexOf("/");
  if (sep > 0) {
    const provider = requested.slice(0, sep);
    const id = requested.slice(sep + 1);
    if (modelAcceptsImageInput(config, { provider, id }) === false) return true;
    // A namespaced candidate row (value shape) may also carry the proof.
    return candidates.some(candidate => candidate.provider === provider && candidate.id === id
      && modelAcceptsImageInput(config, candidate) === false);
  }

  // Bare id: probe the base vendor families plus every configured provider —
  // a positive text-only verdict from any source wins.
  const families = new Set(["openai", "anthropic", "xai", "google-antigravity", ...Object.keys(config.providers ?? {})]);
  const ordered = backendHint === "anthropic"
    ? ["anthropic", ...[...families].filter(family => family !== "anthropic")]
    : ["openai", ...[...families].filter(family => family !== "openai")];
  return ordered.some(provider => modelAcceptsImageInput(config, { provider, id: requested }) === false);
}

/** The 400 body both routes return, so the two errors cannot diverge either. */
export function visionDescriberRejection(
  field: "vision.model" | "visionSidecar.model",
  requested: string,
  config: OcxConfig,
  candidates: readonly VisionCandidateModel[],
): { error: string; allowed: string[] } {
  const auth = sidecarOptionsAuth(config, config.visionSidecar?.anthropicInstance);
  const anthropic = auth.anthropicProviderName && auth.anthropicProvider
    ? { providerName: auth.anthropicProviderName, provider: auth.anthropicProvider, config } : undefined;
  return {
    error: `${field} "${requested}" cannot describe images: it has no image input support, or it is a model the vision sidecar describes FOR.`,
    // The rejection path is not hot, so it resolves the executor itself rather than
    // making every 400 caller thread one through.
    allowed: visionModelOptionsFrom(config, candidates, anthropic).map(option => option.value),
  };
}
