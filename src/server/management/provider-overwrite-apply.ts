/**
 * Applying carried provider fields on overwrite and PATCH.
 *
 * Field lists and the destination check stay in provider-overwrite-carry.ts.
 */
import { changedModelCapabilityProbeAxes, modelCapabilityProbesConfigError, nonBlankStringArrayConfigError, normalizeNonBlankStringArray, pruneModelCapabilityProbes } from "../../config/provider-validation";
import {
  retryOn429PolicyConfigError,
  retryOnResetPolicyConfigError,
  transientRetryOn5xxPolicyConfigError,
} from "../../config/load-degrade";
import { providerTimeoutOverrideConfigError } from "../../config/schema/leaf-validators";
import type { OcxProviderConfig } from "../../types";
import { providerModelDiscoveryConfigError } from "../../providers/model-discovery-config";
import { isConcreteCodexDaybreakModelId } from "../../providers/model-discovery-limits";
export const TIMEOUT_OVERRIDE_FIELDS = ["connectTimeoutMs", "stallTimeoutSec"] as const;

/**
 * The retry policies. They are the one carried group the PATCH field mask did not know, and they
 * are `"editor"` fields, so before this a save that dropped one left no API path to put it back.
 * Each validator is the same strict check the loader's schema applies, so the mask cannot store a
 * block that a later load would reject.
 */
export const RETRY_POLICY_FIELDS = ["retryOn429", "transientRetryOn5xx", "retryOnReset"] as const satisfies
  readonly (keyof OcxProviderConfig)[];


import {
  PROVIDER_COMPAT_CARRY_FIELDS,
  PROVIDER_DISCOVERY_CARRY_FIELDS,
  PROVIDER_DISPLAY_CARRY_FIELDS,
  PROVIDER_REASONING_WIRE_FORMATS,
  PROVIDER_ROUTING_CARRY_FIELDS,
  providerOverwriteKeepsDestination,
  type ProviderOverwriteSample,
} from "./provider-overwrite-carry";

const RETRY_POLICY_VALIDATORS = {
  retryOn429: retryOn429PolicyConfigError,
  transientRetryOn5xx: transientRetryOn5xxPolicyConfigError,
  retryOnReset: retryOnResetPolicyConfigError,
} as const satisfies Record<"retryOn429" | "transientRetryOn5xx" | "retryOnReset", (policy: unknown) => string | null>;


/** Display policies that are plain booleans and can share one validation/patch branch. */
const PROVIDER_BOOLEAN_DISPLAY_FIELDS = ["hideRawReasoning", "rawReasoningAsSummary"] as const satisfies readonly (keyof OcxProviderConfig)[];


/**
 * Carry omitted operator settings on every overwrite, then the omitted compatibility settings
 * only when the destination is unchanged. `live` must be the row read after
 * the route's DNS await, so a PATCH that saved one of them during the wait is kept.
 */
export function carryProviderCompatFields(
  candidate: OcxProviderConfig,
  live: OcxProviderConfig | undefined,
  sample: ProviderOverwriteSample,
): void {
  if (!live) return;
  const target = candidate as unknown as Record<string, unknown>;
  for (const field of PROVIDER_DISPLAY_CARRY_FIELDS) {
    if (sample.submitted.has(field)) continue;
    const stored = live[field];
    // Copy maps rather than alias them, like the compatibility settings below.
    if (stored !== undefined) target[field] = stored !== null && typeof stored === "object" ? structuredClone(stored) : stored;
  }
  if (!providerOverwriteKeepsDestination(candidate, live, sample)) return;
  for (const field of [...PROVIDER_COMPAT_CARRY_FIELDS, ...PROVIDER_DISCOVERY_CARRY_FIELDS, ...PROVIDER_ROUTING_CARRY_FIELDS]) {
    if (sample.submitted.has(field)) continue;
    const stored = live[field];
    if (stored === undefined) continue;
    // Arrays and the retry-policy objects are copied rather than aliased, like `requestPacing`
    // in the route: a later edit of one row must not reach the other through a shared value.
    target[field] = Array.isArray(stored)
      ? [...stored]
      : stored !== null && typeof stored === "object"
        ? structuredClone(stored)
        : stored;
  }
}

/**
 * The batch editor merges onto the persisted row, so stored probe provenance rides along. Hold it
 * to the same rule as PATCH and same-name POST: a new destination drops every flag, and a flag
 * whose declaration the edit changed is dropped while the others stay.
 */
export function dropStaleEditorProbeProvenance(merged: OcxProviderConfig, persisted: OcxProviderConfig | undefined): void {
  const probes = persisted?.modelCapabilityProbes;
  if (!merged.modelCapabilityProbes || !persisted || !probes) return;
  if (!providerOverwriteKeepsDestination(merged, persisted, { submitted: new Set(), namesAuthMode: true })) {
    delete merged.modelCapabilityProbes;
    return;
  }
  pruneModelCapabilityProbes(merged, changedModelCapabilityProbeAxes(probes, persisted, merged));
}

const REASONING_LIST_FIELDS = ["preserveReasoningContentModels", "requiresReasoningPlaceholderModels"] as const;

/**
 * Type checks for a POST that does send one of the settings. `omitReasoningEffortWithToolsModels`
 * is already checked by `providerManagementConfigError`.
 */
export function providerCompatFieldConfigError(provider: Record<string, unknown>): string | null {
  for (const field of REASONING_LIST_FIELDS) {
    const error = nonBlankStringArrayConfigError(provider[field], field);
    if (error) return error;
  }
  const fold = provider.foldDeveloperRoleToSystem;
  if (fold !== undefined && typeof fold !== "boolean") return "foldDeveloperRoleToSystem must be a boolean";
  if (provider.singleLeadingSystemMessage !== undefined && typeof provider.singleLeadingSystemMessage !== "boolean") {
    return "singleLeadingSystemMessage must be a boolean";
  }
  if (provider.omitImageDetail !== undefined && typeof provider.omitImageDetail !== "boolean") return "omitImageDetail must be a boolean";
  if (provider.messagePhaseInference !== undefined && typeof provider.messagePhaseInference !== "boolean") {
    return "messagePhaseInference must be a boolean";
  }
  for (const field of PROVIDER_BOOLEAN_DISPLAY_FIELDS) {
    const value = provider[field];
    if (value !== undefined && typeof value !== "boolean") return `${field} must be a boolean`;
  }
  const preserveResponses = provider.preserveResponsesReasoningContent;
  if (preserveResponses !== undefined && typeof preserveResponses !== "boolean") return "preserveResponsesReasoningContent must be a boolean";
  const promoteAdditionalTools = provider.promoteAdditionalTools;
  if (promoteAdditionalTools !== undefined && typeof promoteAdditionalTools !== "boolean") return "promoteAdditionalTools must be a boolean";
  if (provider.forwardAdvisorTool !== undefined && typeof provider.forwardAdvisorTool !== "boolean") return "forwardAdvisorTool must be a boolean";
  const probesError = modelCapabilityProbesConfigError(provider.modelCapabilityProbes);
  if (probesError) return probesError;
  const wire = provider.reasoningWireFormat;
  if (wire !== undefined && !PROVIDER_REASONING_WIRE_FORMATS.includes(wire as never)) {
    return `reasoningWireFormat must be one of: ${PROVIDER_REASONING_WIRE_FORMATS.join(", ")}`;
  }
  return null;
}

/**
 * PATCH branches for the settings the field mask did not know. `null` clears a field. For the two
 * reasoning lists an empty array is kept rather than deleted: it is the explicit opt-out that stops
 * the registry seed from filling the field back in (see the note under OAUTH_RECONCILE_FIELDS in
 * src/oauth/index.ts).
 */
export function applyProviderCompatPatchFields(
  rawBody: Record<string, unknown>,
  next: OcxProviderConfig,
  name: string,
): { touched: boolean } | { error: string } {
  let touched = false;
  if (Object.hasOwn(rawBody, "codexDaybreakModel")) {
    const value = rawBody.codexDaybreakModel;
    if (name !== "openai") return { error: "codexDaybreakModel requires the canonical openai provider" };
    if (value === null) delete next.codexDaybreakModel;
    else if (isConcreteCodexDaybreakModelId(value)) next.codexDaybreakModel = value;
    else return { error: "codexDaybreakModel must be a concrete GPT model ID or null" };
    touched = true;
  }
  for (const field of REASONING_LIST_FIELDS) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (value === null) {
      delete next[field];
    } else {
      const error = nonBlankStringArrayConfigError(value, field);
      if (error) return { error };
      next[field] = normalizeNonBlankStringArray(value as string[]);
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "foldDeveloperRoleToSystem")) {
    const value = rawBody.foldDeveloperRoleToSystem;
    if (value === null) delete next.foldDeveloperRoleToSystem;
    else if (typeof value === "boolean") next.foldDeveloperRoleToSystem = value;
    else return { error: "foldDeveloperRoleToSystem must be a boolean" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "singleLeadingSystemMessage")) {
    const value = rawBody.singleLeadingSystemMessage;
    if (value === null) delete next.singleLeadingSystemMessage;
    else if (typeof value === "boolean") next.singleLeadingSystemMessage = value;
    else return { error: "singleLeadingSystemMessage must be a boolean" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "omitImageDetail")) {
    const value = rawBody.omitImageDetail;
    if (value === null) delete next.omitImageDetail;
    else if (typeof value === "boolean") next.omitImageDetail = value;
    else return { error: "omitImageDetail must be a boolean" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "messagePhaseInference")) {
    const value = rawBody.messagePhaseInference;
    if (value === null) delete next.messagePhaseInference;
    else if (typeof value === "boolean") next.messagePhaseInference = value;
    else return { error: "messagePhaseInference must be a boolean" };
    touched = true;
  }
  for (const field of PROVIDER_BOOLEAN_DISPLAY_FIELDS) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (value === null) delete next[field];
    else if (typeof value === "boolean") next[field] = value;
    else return { error: `${field} must be a boolean` };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "preserveResponsesReasoningContent")) {
    const value = rawBody.preserveResponsesReasoningContent;
    if (value === null) delete next.preserveResponsesReasoningContent;
    else if (typeof value === "boolean") next.preserveResponsesReasoningContent = value;
    else return { error: "preserveResponsesReasoningContent must be a boolean" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "promoteAdditionalTools")) {
    const value = rawBody.promoteAdditionalTools;
    if (value === null) delete next.promoteAdditionalTools;
    else if (typeof value === "boolean") next.promoteAdditionalTools = value;
    else return { error: "promoteAdditionalTools must be a boolean" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "forwardAdvisorTool")) {
    const value = rawBody.forwardAdvisorTool;
    if (value === null) delete next.forwardAdvisorTool;
    else if (typeof value === "boolean") next.forwardAdvisorTool = value;
    else return { error: "forwardAdvisorTool must be a boolean" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "inferContextWindow")) {
    const value = rawBody.inferContextWindow;
    if (value === null) delete next.inferContextWindow;
    else if (typeof value === "boolean") next.inferContextWindow = value;
    else return { error: "inferContextWindow must be a boolean or null" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "reasoningWireFormat")) {
    const value = rawBody.reasoningWireFormat;
    if (value === null) {
      delete next.reasoningWireFormat;
    } else {
      const format = PROVIDER_REASONING_WIRE_FORMATS.find(candidate => candidate === value);
      if (!format) return { error: `reasoningWireFormat must be one of: ${PROVIDER_REASONING_WIRE_FORMATS.join(", ")}` };
      next.reasoningWireFormat = format;
    }
    touched = true;
  }
  // The retry policies. They are validated here, like `requestPacing` and `upstreamHttpVersion`,
  // because PATCH does not run the config schema: only POST does, through
  // `validateConfigCandidate`. A malformed block that reached disk would fail the load and take
  // the whole provider table to the default config with it, so the mask refuses it rather than
  // storing something the loader will reject. `null` leaves the row entirely: the schema reads an
  // absent block as "off", so deleting the key is what disables one, not storing `{enabled:false}`.
  for (const field of RETRY_POLICY_FIELDS) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (value === null) {
      delete next[field];
    } else {
      const error = RETRY_POLICY_VALIDATORS[field](value);
      if (error) return { error };
      next[field] = structuredClone(value) as OcxProviderConfig[typeof field];
    }
    touched = true;
  }
  for (const field of TIMEOUT_OVERRIDE_FIELDS) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (value === null) {
      delete next[field];
    } else {
      const error = providerTimeoutOverrideConfigError({ [field]: value });
      if (error) return { error };
      // A named, non-null JSON field can only pass validation with an integer.
      next[field] = value as number;
    }
    touched = true;
  }
  // `null` or `{}` clears the block; anything else must pass the same check POST applies.
  if (Object.hasOwn(rawBody, "modelDiscovery")) {
    const value = rawBody.modelDiscovery;
    const error = value === null ? null : providerModelDiscoveryConfigError(value);
    if (error) return { error };
    if (value === null || Object.keys(value as object).length === 0) delete next.modelDiscovery;
    else next.modelDiscovery = structuredClone(value) as NonNullable<OcxProviderConfig["modelDiscovery"]>;
    touched = true;
  }
  return { touched };
}
