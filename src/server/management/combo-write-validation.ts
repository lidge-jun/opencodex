import {
  CODEX_ACCOUNT_NAMESPACE_COMBO_ALIAS_COLLISION_ERROR,
  codexAccountNamespaceForModel,
} from "../../codex/account-namespace-match";
import {
  comboConfigIssues,
  comboDisabledModelId,
  comboDisabledModelSelectors,
  comboModelId,
  comboPublicModelId,
  normalizeComboConfig,
  resolveComboId,
  type NormalizedComboConfig,
} from "../../combos/types";
import { mergeModelCapabilities, modelCapabilitiesConfigError } from "../../config/provider-validation";
import { modelRecordValue } from "../../reasoning-effort";
import {
  customRowInputModalities,
  isVisionSidecarConsumer,
  modelAcceptsImageInput,
} from "../../vision/eligibility";
import type { OcxComboConfig, OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { parseVisionSidecarTargets, sparseComboConfig } from "./combo-routes-support";
import { comboRevision } from "./combo-takeover";
import { decisionModelRouteError, normalizeDecisionModelSelector } from "./decision-model-validation";
import { shadowCallTargetError } from "./shadow-call-validation";
import { isPlainRecord } from "./request-input";

interface ComboWriteConditions {
  id: string;
  renameFrom?: string;
  sourceId: string;
  ifRevision?: string;
  ifAbsent: boolean;
}

interface ComboWriteRequest extends ComboWriteConditions {
  combo: unknown;
  visionSidecarTargets: unknown;
}

interface SidecarEnrollment {
  targets: { provider: string; model: string }[];
  patches: Map<string, Record<string, { inputModalities: string[] }>>;
}

export interface ComboWritePlan extends ComboWriteConditions {
  nextCombos: Record<string, OcxComboConfig>;
  stored: OcxComboConfig;
  newPublicModel: string;
  migratedModels: Map<string, string>;
  oldDisabledSelectors: Set<string>;
  newDisabledModel: string;
  sidecar: SidecarEnrollment;
}

export function parseComboWrite(config: OcxConfig, body: unknown): ComboWriteRequest | Response {
  if (!isPlainRecord(body)) {
    return jsonResponse({ error: "request body must be an object" }, 400);
  }
  if (typeof body.id !== "string" || !body.id.trim()) {
    return jsonResponse({ error: "id is required and must be a string" }, 400);
  }
  const id = body.id.trim();
  if (body.ifRevision !== undefined && typeof body.ifRevision !== "string") {
    return jsonResponse({ error: "ifRevision must be a string" }, 400);
  }
  if (body.ifAbsent !== undefined && body.ifAbsent !== true) {
    return jsonResponse({ error: "ifAbsent must be true when present" }, 400);
  }
  // Create-only: refuse instead of replacing a combo another writer created under this id.
  const ifAbsent = body.ifAbsent === true;
  if (ifAbsent && (body.ifRevision !== undefined || body.renameFrom !== undefined)) {
    return jsonResponse({ error: "ifAbsent cannot be combined with ifRevision or renameFrom" }, 400);
  }
  let renameFrom: string | undefined;
  if (body.renameFrom !== undefined) {
    if (typeof body.renameFrom !== "string" || !body.renameFrom.trim()) {
      return jsonResponse({ error: "renameFrom must be a non-empty string" }, 400);
    }
    renameFrom = body.renameFrom.trim();
    if (renameFrom === id) {
      return jsonResponse({ error: "renameFrom must differ from id" }, 400);
    }
    if (!Object.hasOwn(config.combos ?? {}, renameFrom) && body.ifRevision === undefined) {
      return jsonResponse({ error: `combo "${renameFrom}" does not exist` }, 400);
    }
  }
  return {
    id, renameFrom, sourceId: renameFrom ?? id, ifRevision: body.ifRevision, ifAbsent,
    combo: body.combo, visionSidecarTargets: body.visionSidecarTargets,
  };
}

function checkComboWrite(config: OcxConfig, input: ComboWriteRequest, previous?: OcxComboConfig): Response | null {
  const { id, renameFrom, ifRevision, ifAbsent } = input;
  const conflict = () => jsonResponse({ error: "combo revision conflict", code: "combo_revision_conflict" }, 409);
  if (ifRevision !== undefined && (!previous || comboRevision(previous) !== ifRevision)) return conflict();
  if (ifAbsent && previous) return conflict();
  if (renameFrom && Object.hasOwn(config.combos ?? {}, id)) {
    if (ifRevision !== undefined) return conflict();
    return jsonResponse({ error: `combo "${id}" already exists` }, 400);
  }
  return null;
}

function preserveTargetOptions(target: unknown, previous: OcxComboConfig["targets"]): unknown {
  // A non-record entry stays as the client sent it so comboConfigIssues reports it.
  // Reading `lastResort` off it here would throw in place of that structured 400.
  if (!isPlainRecord(target)) return target;
  if (["lastResort", "metered", "costTier"].every(key => Object.hasOwn(target, key))) return target;
  const rawProvider = target.provider;
  const rawModel = target.model;
  if (typeof rawProvider !== "string" || typeof rawModel !== "string") return target;
  // Identity is trimmed on both sides: the normalizer trims too, so a re-sent
  // " b " must still match the stored "b" instead of losing the flag.
  const provider = rawProvider.trim();
  const model = rawModel.trim();
  const before = previous.find(
    candidate => typeof candidate?.provider === "string" && typeof candidate?.model === "string"
      && candidate.provider.trim() === provider && candidate.model.trim() === model,
  );
  // `metered` is carried the same way: dropping it on a GUI round-trip would open a
  // pay-per-use target to every issued key. `costTier` is sparse JEV metadata and
  // stays with the same target across dashboard round-trips.
  return {
    ...target,
    ...(!Object.hasOwn(target, "lastResort") && before?.lastResort ? { lastResort: true } : {}),
    ...(!Object.hasOwn(target, "metered") && before?.metered ? { metered: true } : {}),
    ...(!Object.hasOwn(target, "costTier") && before?.costTier ? { costTier: before.costTier } : {}),
  };
}

function effectiveCombo(requested: Record<string, unknown>, previous?: OcxComboConfig): unknown {
  const combo = { ...requested };
  if (!previous) return combo;

  const preserve = (key: keyof OcxComboConfig) => {
    if (!Object.hasOwn(requested, key) && previous[key] !== undefined) combo[key] = previous[key];
  };
  if (requested.strategy === undefined || requested.strategy === "failover") {
    for (const key of ["quotaOnlyFallback", "preserveFallbackModel"] as const) {
      if (previous[key] === true) preserve(key);
    }
  }
  preserve("cooldownReprobe");
  if (requested.strategy === "jev") {
    for (const key of [
      "decisionQuotaSignals", "jevSubscriptionFallback", "jevQuotaPacing",
      "decisionTrustModelProfiles", "jevEffortMode", "decisionQuotaTiers",
    ] as const) preserve(key);
    if (previous.sessionPin != null) preserve("sessionPin");
  }
  if (previous.allowMeteredTargets === true) preserve("allowMeteredTargets");
  for (const key of [
    "cooldownMs", "waitForCooldownMs", "cooldownWaitPolicy", "reasoningEffortMode", "imageInput",
    "capabilityPolicy", "contextWindowPolicy", "onUnservable", "description", "defaultEffortMode",
  ] as const) preserve(key);
  if (Array.isArray(requested.targets) && Array.isArray(previous.targets)) {
    combo.targets = requested.targets.map(target => preserveTargetOptions(target, previous.targets));
  }
  if (requested.strategy === "jev") {
    if (!Object.hasOwn(requested, "decisionProvider") && !Object.hasOwn(requested, "decisionModel")) {
      preserve("decisionProvider");
      preserve("decisionModel");
    }
    preserve("decisionTimeoutMs");
  }
  return combo;
}

function validateComboRoutes(
  config: OcxConfig,
  { id, sourceId }: ComboWriteRequest,
  nextCombos: Record<string, OcxComboConfig>,
): Response | null {
  const prospectiveConfig = { ...config, combos: nextCombos };
  // Decision routes follow the same combo identity migration as agent/shadow references,
  // retaining any synthetic suffix while resolving the old identity against the old map.
  if (config.combos?.[sourceId]) {
    const nextPublicModel = comboPublicModelId(id, nextCombos[id]!);
    for (const [otherId, combo] of Object.entries(nextCombos)) {
      if (otherId === id || typeof combo.decisionModel !== "string") continue;
      const model = combo.decisionModel.trim();
      const selector = normalizeDecisionModelSelector(config, model);
      if (resolveComboId(config, selector) !== sourceId) continue;
      const nextSelector = selector === comboModelId(sourceId) ? comboModelId(id) : nextPublicModel;
      nextCombos[otherId] = { ...combo, decisionModel: nextSelector + model.slice(selector.length) };
    }
  }
  const validationOptions = {
    requireEnabledTarget: true,
    requireUsableDecisionService: true,
    combos: nextCombos,
    codexAccountNamespaces: config.codexAccountNamespaces,
    excludeComboId: sourceId,
    normalizeDecisionModel: (model: string) => normalizeDecisionModelSelector(prospectiveConfig, model),
  };
  // `field` names the top-level combo field of the first issue, so a client can tell a target or
  // JEV-setting refusal from an alias or rename one without parsing the message.
  const invalid = comboConfigIssues(id, nextCombos[id], config.providers, validationOptions)[0];
  if (invalid) {
    const field = invalid.path[0];
    return jsonResponse({ error: invalid.message, ...(typeof field === "string" ? { field } : {}) }, 400);
  }
  for (const [otherId, combo] of Object.entries(nextCombos)) {
    if (typeof combo.decisionModel !== "string") continue;
    const issue = otherId === id ? undefined : comboConfigIssues(otherId, combo, config.providers, {
      combos: nextCombos,
      codexAccountNamespaces: config.codexAccountNamespaces,
      normalizeDecisionModel: validationOptions.normalizeDecisionModel,
    }).find(issue => issue.path[0] === "decisionModel");
    const routeError = issue?.message ?? decisionModelRouteError(prospectiveConfig, otherId, combo.decisionModel);
    if (routeError) return jsonResponse({ error: issue ? `combo "${otherId}": ${routeError}` : routeError }, 400);
  }
  return null;
}

function prepareSidecar(config: OcxConfig, normalized: NormalizedComboConfig, raw: unknown): SidecarEnrollment | Response {
  const sidecarParsed = parseVisionSidecarTargets(
    raw,
    new Set(normalized.targets.map((target) => `${target.provider}/${target.model}`)),
  );
  if (sidecarParsed.error) return jsonResponse({ error: sidecarParsed.error }, 400);
  const sidecarPatches: SidecarEnrollment["patches"] = new Map();
  if (sidecarParsed.targets?.length) {
    if (normalized.imageInput === "disabled") {
      return jsonResponse({ error: "visionSidecarTargets requires imageInput not disabled" }, 400);
    }
    for (const { provider, model } of sidecarParsed.targets) {
      const providerRow = config.providers?.[provider];
      if (!providerRow) {
        return jsonResponse({ error: `visionSidecarTargets entry "${provider}/${model}" has no configured provider` }, 400);
      }
      // A text-only declaration would HIDE a real capability; never overwrite one.
      if (modelAcceptsImageInput(config, { provider, id: model }) === true) {
        return jsonResponse({ error: `visionSidecarTargets entry "${provider}/${model}" already accepts image input` }, 400);
      }
      // Already a consumer through any runtime source (exact declaration, custom row,
      // noVisionModels, legacy record, registry enrichment): the catalog already
      // advertises image for it. Writing the declaration again would be a no-op write.
      if (isVisionSidecarConsumer(config, provider, model)) continue;
      // Read the declaration the way the runtime does: exact capability axis, then the
      // operator's custom row, then the provider's per-model modality hint. A row without
      // text (audio-only) cannot be widened by the sidecar, and writing ["text"] on the
      // capability axis would silently override that declaration.
      const capabilityRow = Object.hasOwn(providerRow.modelCapabilities ?? {}, model)
        ? providerRow.modelCapabilities?.[model] : undefined;
      const declared = capabilityRow?.inputModalities
        ?? customRowInputModalities(config, provider, model)
        ?? modelRecordValue(providerRow.modelInputModalities, model);
      if (declared !== undefined && !declared.includes("text")) {
        return jsonResponse({ error: `visionSidecarTargets entry "${provider}/${model}" is declared without text input; the Vision Sidecar cannot cover it` }, 400);
      }
      const patch = sidecarPatches.get(provider) ?? {};
      patch[model] = { inputModalities: ["text"] };
      sidecarPatches.set(provider, patch);
    }
    for (const [providerName, patch] of sidecarPatches) {
      // Validate the map that will be persisted, not just the patch: a provider already at
      // the modelCapabilities cap would otherwise save an oversized map that load-time
      // sanitization truncates, silently dropping the new text-only declaration.
      const merged = mergeModelCapabilities(config.providers?.[providerName]?.modelCapabilities, patch);
      const error = modelCapabilitiesConfigError(patch) ?? (merged ? modelCapabilitiesConfigError(merged) : null);
      if (error) return jsonResponse({ error: `visionSidecarTargets for provider "${providerName}": ${error}` }, 400);
    }
  }
  return { targets: sidecarParsed.targets ?? [], patches: sidecarPatches };
}

function storedCombo(normalized: NormalizedComboConfig): OcxComboConfig {
  const {
    alias: normalizedAlias,
    nativeAlias: normalizedNativeAlias,
    displayName: normalizedDisplayName,
    ...normalizedBase
  } = sparseComboConfig(normalized);
  return {
    ...normalizedBase,
    targets: normalizedBase.targets.map(({ lastResort, metered, modelProfile, costTier, ...target }) => ({
      ...target,
      ...(lastResort ? { lastResort: true } : {}),
      ...(metered ? { metered: true } : {}),
      ...(modelProfile ? { modelProfile } : {}),
      ...(costTier ? { costTier } : {}),
    })),
    ...(normalizedAlias ? { alias: normalizedAlias } : {}),
    ...(normalizedNativeAlias ? { nativeAlias: true } : {}),
    ...(normalizedDisplayName ? { displayName: normalizedDisplayName } : {}),
  };
}

export function prepareComboWrite(config: OcxConfig, input: ComboWriteRequest): ComboWritePlan | Response {
  const { id, sourceId, renameFrom, ifRevision, ifAbsent } = input;
  const previous = config.combos?.[sourceId];
  const conflict = checkComboWrite(config, input, previous);
  if (conflict) return conflict;
  if (!isPlainRecord(input.combo)) return jsonResponse({ error: "combo must be an object" }, 400);

  const nextCombos = { ...(config.combos ?? {}) };
  if (renameFrom) delete nextCombos[renameFrom];
  nextCombos[id] = effectiveCombo(input.combo, previous) as OcxComboConfig;
  const invalid = validateComboRoutes(config, input, nextCombos);
  if (invalid) return invalid;
  const normalized = normalizeComboConfig(nextCombos[id]);
  const sidecar = prepareSidecar(config, normalized, input.visionSidecarTargets);
  if (sidecar instanceof Response) return sidecar;

  const stored = storedCombo(normalized);
  const oldPublicModel = previous ? comboPublicModelId(sourceId, previous) : null;
  const newPublicModel = comboPublicModelId(id, normalized);
  const disabledIdentityChanged = previous !== undefined && (
    renameFrom !== undefined
    || oldPublicModel !== newPublicModel
    || (previous.nativeAlias === true) !== normalized.nativeAlias
  );
  const oldDisabledSelectors = disabledIdentityChanged
    ? new Set(comboDisabledModelSelectors(sourceId, previous))
    : new Set<string>();
  const newDisabledModel = comboDisabledModelId(id, normalized);
  if (codexAccountNamespaceForModel(config.codexAccountNamespaces, newPublicModel)) {
    return jsonResponse({ error: CODEX_ACCOUNT_NAMESPACE_COMBO_ALIAS_COLLISION_ERROR }, 409);
  }
  nextCombos[id] = stored;
  const migratedModels = new Map<string, string>();
  if (oldPublicModel && oldPublicModel !== newPublicModel && previous?.nativeAlias !== true) {
    migratedModels.set(oldPublicModel, newPublicModel);
  }
  if (renameFrom) {
    // A bare native id is ambiguous after the alias changes. Preserve it as a native route,
    // while the unambiguous canonical combo reference follows the renamed combo.
    migratedModels.set(
      comboModelId(renameFrom),
      previous?.nativeAlias === true ? comboModelId(id) : newPublicModel,
    );
  }
  const currentShadowTarget = config.shadowCallIntercept?.model;
  const migratedShadowTarget = currentShadowTarget
    ? migratedModels.get(currentShadowTarget)
    : undefined;
  if (migratedShadowTarget) {
    const targetError = shadowCallTargetError({ ...config, combos: nextCombos }, migratedShadowTarget);
    if (targetError) return jsonResponse({ error: targetError }, 400);
  }
  return {
    id, sourceId, renameFrom, ifRevision, ifAbsent, nextCombos, stored, newPublicModel,
    migratedModels, oldDisabledSelectors, newDisabledModel, sidecar,
  };
}
