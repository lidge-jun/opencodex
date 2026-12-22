import type { RequestPolicyView } from "../auth-cors";
import type { ServeOptionsContext } from "./serve-contract";
import { modelAliasIdPromoter } from "./model-alias-id";
import { codexAccountModelRows } from "./codex-account-model-rows";
import { knownModelIdsForProvider } from "../../router";
import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { providerCodexAccountMode } from "../../providers/registry";
import {
  codexAccountNamespaceEntries,
  isMainCodexAccountTarget,
} from "../../codex/account-namespaces";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import {
  availableAccountGatedNativeModels,
  codexModelEntitlementStateForAccount,
} from "../../codex/model-entitlements";
import { resolveAdmittedCodexModelEntitlements } from "../../codex/model-entitlement-admission";
import { CatalogGatherBusyError } from "../../codex/catalog/provider-fetch";
import { formatErrorResponse } from "../../bridge";
import {
  isAllowedRequestOrigin,
  jsonResponse,
  resolveApiAuth,
  withCors,
} from "../auth-cors";
import {
  resolveAdmissionModelScope,
  routeAllowedByScope,
} from "../admission-model-scope";
import {
  desktopSnapshotBusyResponse,
  renderAnthropicModelListing,
} from "./anthropic-model-listing";
import { buildDesktopDiscoveryInputs } from "../../claude/desktop-discovery-inputs";
import { observeModelCacheRevision } from "../../codex/model-cache";
import { fetchAllModels } from "../management-api";
import { recordCursorSeen } from "../../integrations/cursor-seen";
import { detectCursorInstalls } from "../../integrations/cursor-detect";
import { loadCursorEffortTable } from "../../integrations/cursor-effort-table";
import {
  expandCursorEffortRow,
  knownEffortRowIds,
} from "../effort-row";
import {
  catalogFastRowEligible,
  expandFastRow,
} from "../fast-row";
import {
  grokEffortFields,
  modelCapabilityFields,
} from "../models-capabilities";

export async function serveDiscoveredModels(
  req: Request,
  url: URL,
  policy: RequestPolicyView,
  ctx: ServeOptionsContext,
): Promise<Response> {
  let config = ctx.config;
  // #809: the catalog read sits immediately before model discovery because it shares
  // that route's admission rationale exactly. Keep them adjacent so a future change to
  // one is made in sight of the other.
  // Model discovery never forwards Authorization upstream, so the broader admission
  // set (Authorization / x-api-key / x-opencodex-api-key) is safe here and required by
  // remote OpenAI-style bearer clients and Claude gateway discovery (anthropic-version).
  const admission = resolveApiAuth(req, policy);
  if (!admission) return withCors(formatErrorResponse(401, "authentication_error", "opencodex API key required"), req, policy);
  if (!isAllowedRequestOrigin(req, policy)) {
    return withCors(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"), req, policy);
  }
  const wantsDesktopConfig = url.searchParams.get("format") === "desktop-config";
  if (wantsDesktopConfig && (url.searchParams.get("ids") === "cli" || url.searchParams.has("client_version"))) {
    return jsonResponse({ error: "Desktop config format cannot use CLI or client-version selectors" }, 400, req, policy);
  }
  // The Integrations page reports whether a Cursor client has reached this proxy; the
  // recorder keeps only a bounded User-Agent value and a timestamp, in memory.
  recordCursorSeen(req.headers);
  const providerContentRevisions = new Map<string, string>();
  // Entitlement resolution and imports can outlive the gather that chose these rows.
  const canInstallAliases = () => config === ctx.config
    && [...providerContentRevisions].every(([provider, revision]) => observeModelCacheRevision(provider) === revision);
  let goModels;
  let modelEntitlements;
  try {
    [goModels, modelEntitlements] = await Promise.all([
      fetchAllModels(config, { providerContentRevisions, allowSuperseded: true, publishProjection: projection => { config = projection; } }),
      // Codex sends its own client_version on this request, and upstream filters the
      // entitlement roster by it. Passing it through is what stops an entitled account
      // being told it cannot use models a newer client can (#2886).
      // The request signal fences the credential phase too: a client that has already
      // gone away must not keep a native-main token refresh alive, and its late result
      // must not commit on behalf of a request that no longer exists.
      resolveAdmittedCodexModelEntitlements(config, {
        clientVersion: url.searchParams.get("client_version"),
        signal: req.signal,
      }),
    ]);
  } catch (error) {
    if (error instanceof CatalogGatherBusyError) {
      if (wantsDesktopConfig && !canInstallAliases()) return desktopSnapshotBusyResponse(req, policy);
      return withCors(new Response(JSON.stringify({ error: { type: "server_error", code: "catalog_busy", message: error.message } }), {
        status: 503,
        headers: { "content-type": "application/json", "Retry-After": "1" },
      }), req, policy);
    }
    throw error;
  }
  const { accountBoundNativeOpenAiSlugsBySelector, configuredNativeAliasSlugs, desktopAllowlistSuppressedNativeSlugs, disabledNativeSlugs, exactComboCatalogSlugs, NATIVE_OPENAI_MODELS, nativeContextLimits, nativeInputModalities, nativeOpenAiContextWindow, nativeOpenAiMaxOutputTokens, nativeOpenAiContextTier, nativeOpenAiSlugs, nativeReasoningEfforts, nativeDefaultReasoningEffort, shouldIncludeAccountBoundNativeOpenAi, shouldIncludeNativeOpenAi, uniqueCatalogModelsForRawPublicList, visibleCodexAccountSelectors, visibleNativeSlugs, desktopVisibleNativeSlugs } = await import("../../codex/catalog");
  const { ACCOUNT_GATED_NATIVE_OPENAI_MODELS } = await import("../../codex/catalog/native-models");
  const includeNativeOpenAi = shouldIncludeNativeOpenAi(config);
  const includeAccountBoundNativeOpenAi = shouldIncludeAccountBoundNativeOpenAi(config);
  const bareEligibleAccountIds = providerCodexAccountMode(
    OPENAI_CODEX_PROVIDER_ID,
    config.providers[OPENAI_CODEX_PROVIDER_ID],
  ) === "direct" ? new Set([MAIN_CODEX_ACCOUNT_ID]) : undefined;
  const availableBareGatedNativeSlugs = availableAccountGatedNativeModels(
    modelEntitlements,
    bareEligibleAccountIds,
  );
  const availableAccountGatedNativeSlugs = availableAccountGatedNativeModels(modelEntitlements);
  const availableBareNativeSlugs = NATIVE_OPENAI_MODELS.filter(slug => (
    !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug) || availableBareGatedNativeSlugs.has(slug)
  ));
  const availableAccountNativeSlugs = NATIVE_OPENAI_MODELS.filter(slug => (
    !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug) || availableAccountGatedNativeSlugs.has(slug)
  ));
  const nativeSlugs = includeNativeOpenAi
    ? nativeOpenAiSlugs().filter(slug => (
        !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug) || availableBareGatedNativeSlugs.has(slug)
      ))
    : [];
  const disabledNatives = disabledNativeSlugs(config);
  const disabledModels = new Set(config.disabledModels ?? []);
  const exactComboSlugs = exactComboCatalogSlugs(config);
  const shadowedNativeSlugs = configuredNativeAliasSlugs(config);
  const suppressedBareNativeSlugs = new Set<string>([
    ...desktopAllowlistSuppressedNativeSlugs(config),
    ...[...ACCOUNT_GATED_NATIVE_OPENAI_MODELS].filter(slug => !availableBareGatedNativeSlugs.has(slug)),
  ]);
  const accountSelectors = includeAccountBoundNativeOpenAi
    ? visibleCodexAccountSelectors(config)
    : [];
  const accountTargets = new Map(codexAccountNamespaceEntries(config));
  const accountNativeSlugsBySelector = includeAccountBoundNativeOpenAi
    ? new Map([...accountBoundNativeOpenAiSlugsBySelector(config)].map(([selector, slugs]) => {
      const target = accountTargets.get(selector);
      const accountId = target && isMainCodexAccountTarget(target) ? MAIN_CODEX_ACCOUNT_ID : target;
      return [selector, slugs.filter(slug => (
        !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug)
        || (accountId !== undefined
          && codexModelEntitlementStateForAccount(modelEntitlements, accountId, slug) === "granted")
      ))] as const;
    }))
    : new Map<string, readonly string[]>();
  const accountNativeSlugs = [...new Set(
    [...accountNativeSlugsBySelector.values()].flatMap(slugs => [...slugs]),
  )];
  const desktopInputs = buildDesktopDiscoveryInputs({
    config, models: goModels, modelEntitlements,
    desktopNativeCandidates: desktopVisibleNativeSlugs(config),
  });
  const goOrdered = desktopInputs.routedModels;
  // Claude Code / Claude Desktop gateway model discovery (GET /v1/models with
  // Anthropic-style headers; 003 G1-G8 + devlog 131). Entries use the official
  // ModelInfo shape incl. capabilities (effort ladder / thinking) — Desktop 3P can
  // only learn capabilities through discovery, and Claude Code 2.1.207 strips the
  // extra fields (backward-safe). Ids are the claude-opus-4-8-{code} Desktop
  // aliases; legacy claude-ocx-* ids keep decoding via resolveAlias. Detection:
  // anthropic-version header (Claude Code sends it) or explicit ?flavor=anthropic.
  // Codex catalog (client_version) and the OpenAI list shape below stay byte-identical.
  const wantsAnthropicList = wantsDesktopConfig || req.headers.get("anthropic-version") !== null
    || url.searchParams.get("flavor") === "anthropic";
  /**
   * Whether a NATIVE slug may carry a Fast sibling.
   *
   * Both halves are required. Upstream asserts the tier per model — the same
   * `additional_speed_tiers` the Codex picker's own toggle is built from — but an
   * operator capability override or the final wire resolution can still make the
   * route ineligible, and `decideTier` would then drop the tier the row advertised.
   */
  const nativeFastEligible = (metadataId: string): boolean =>
    catalogFastRowEligible(config, { provider: OPENAI_CODEX_PROVIDER_ID, id: metadataId, native: true });

  /**
   * Whether a routed catalog row may carry a Fast sibling.
   *
   * A combo is its own namespace with no `config.providers` entry — declaring a
   * provider named `combo` is rejected (combos/types.ts:191) — so provider lookup
   * cannot classify it. Its aggregated `supportsServiceTier` describes the Fast picker
   * choice under the Combo's current policy, independently of Ultrafast.
   */
  const catalogRowFastEligible = (m: { provider: string; id: string; supportsServiceTier?: boolean }): boolean =>
    catalogFastRowEligible(config, m);

  if (wantsAnthropicList && !url.searchParams.has("client_version")) {
    return renderAnthropicModelListing({
      req, url, policy, config, desktopInputs, wantsDesktopConfig, canInstallAliases,
      fastEligible: model => model.provider === "native"
        ? nativeFastEligible(model.id)
        : catalogRowFastEligible(model),
    });
  }
  if (url.searchParams.has("client_version")) {
    const { buildCodexModelList } = await import("../codex-model-list");
    return jsonResponse(buildCodexModelList({
      config, nativeSlugs, availableAccountNativeSlugs, accountNativeSlugs,
      accountNativeSlugsBySelector, goOrdered, exactComboSlugs, accountSelectors,
      suppressedBareNativeSlugs, disabledModels, roster: { snapshot: modelEntitlements, accountTargets },
    }), 200, req, policy);
  }
  // OpenAI list shape: native gpt bare + routed models namespaced "<provider>/<id>"
  // (pure availability list — disabled natives are omitted entirely).
  // Cursor's local-agent runtime (Private Inference build) reads api_types + capabilities
  // to enable its effort control; every other consumer ignores them. See
  // src/server/models-capabilities.ts.
  const nativeLimits = nativeContextLimits(config);
  const nativeContextInput = (metadataId: string) => {
    const tier = nativeOpenAiContextTier(metadataId, nativeLimits);
    return tier
      ? { contextWindow: tier.defaultWindow, longContextWindow: tier.longWindow }
      : { contextWindow: nativeOpenAiContextWindow(metadataId, nativeLimits) };
  };
  const nativeModelRow = (id: string, metadataId = id, policyId?: string) => ({
      id,
      object: "model",
      created: 0,
      owned_by: "openai",
      ...(policyId ? { policy_id: policyId } : {}),
      ...grokEffortFields(
        nativeReasoningEfforts(metadataId),
        nativeDefaultReasoningEffort(metadataId),
      ),
      ...modelCapabilityFields({
        reasoningEfforts: nativeReasoningEfforts(metadataId),
        // Cursor "Max Mode": advertise the family's default/long pair (272k/922k for
        // GPT-5.6) so the client can pick per request; without a tier, the effective
        // window is the only value.
        ...nativeContextInput(metadataId),
        maxOutputTokens: nativeOpenAiMaxOutputTokens(metadataId),
        inputModalities: nativeInputModalities(metadataId),
      }),
    });
  // Resolved once per request, not per model: the global fast switch offers the fast
  // identity to clients that have no Fast toggle of their own. Null when the switch is
  // off, so the row mapper does no work and loads no adapter module.
  const cursorFastIdForListing = config.fastMode === true
    ? await (async () => {
      const { cursorFastIdFor } = await import("../../adapters/cursor/catalog");
      return (modelId: string, provider = "cursor") => provider === "cursor" ? cursorFastIdFor(modelId) : undefined;
    })()
    : null;
  // Selector-active discovery follows the same complete supported set as the Codex catalog
  // for both bare and qualified rows. Without selectors, the live catalog continues to own
  // bare availability.
  const selectorNativeSlugs = accountSelectors.length > 0
    ? availableBareNativeSlugs.filter(slug => !disabledNatives.has(slug))
    : [];
  const bareSelectorNativeSlugs = accountSelectors.length > 0
    ? selectorNativeSlugs
    : [];
  const visibleNatives = includeNativeOpenAi
    ? accountSelectors.length > 0
      ? bareSelectorNativeSlugs.filter(slug => !shadowedNativeSlugs.has(slug))
      : visibleNativeSlugs(config)
    : [];
  const visibleAccountNatives = codexAccountModelRows(accountSelectors, accountNativeSlugsBySelector, disabledNatives, disabledModels);
  // What a scoped key may see, filtered by the same predicate that refuses
  // it on the data plane, so the catalog and the send path cannot disagree.
  // This is a convenience, never the boundary: hiding a row only stops a
  // client that reads the catalog first, which is why the refusal lives on
  // the request path and this filter reuses it rather than replacing it.
  // Filtering happens where the resolved provider and model are still in
  // hand -- a published id is a selector, and re-resolving one here would
  // re-run combo selection just to render a list.
  // Budgets stay out of the listing: a model whose budget ran out is still the key's to call
  // after the reset, and its refusal says so. Hiding it would read as a scope change.
  const listScope = resolveAdmissionModelScope(config, admission, { budgets: false });
  const listAllows = (providerName: string, modelId: string): boolean =>
    routeAllowedByScope(listScope, { providerName, modelId });
  // The projection is opt-in. Keep the default path free of Cursor install detection,
  // and resolve the bundle table once for the whole list rather than once per row.
  const effortRowsEnabled = config.cursorEffortRows === true;
  // Explicit opt-out skips policy resolution and additional rows.
  const fastRowsEnabled = config.fastRows !== false;
  // One inventory serves both grammars; building it twice would double the work on a
  // hot path for no benefit.
  const effortRowKnownIds = effortRowsEnabled || fastRowsEnabled
    ? knownEffortRowIds(config)
    : undefined;
  const privateInference = effortRowsEnabled
    ? detectCursorInstalls().find(install => install.build === "private-inference")
    : undefined;
  const cursorEffortTable = effortRowsEnabled
    ? (ctx.deps.managementApi?.loadCursorEffortTable ?? loadCursorEffortTable)(privateInference)
    : null;
  const expandedNativeModelRow = (id: string, metadataId = id, policyId?: string) => {
    const reasoningEfforts = nativeReasoningEfforts(metadataId);
    return expandCursorEffortRow(nativeModelRow(id, metadataId, policyId), reasoningEfforts, config, {
      knownIds: effortRowKnownIds,
      table: cursorEffortTable,
      supportsReasoning: reasoningEfforts.length > 0,
    }).flatMap(row => expandFastRow(
      row,
      // Only the BASE row earns a fast sibling. An effort row already spent the
      // grammar, and the parser requires the stripped base to be routable, so
      // `<base>--<effort>--fast` would publish a row no ingress can resolve.
      row.id === id && nativeFastEligible(metadataId),
      config,
      effortRowKnownIds,
    ));
  };
  const promoteAliasId = modelAliasIdPromoter(config);
  const { effectiveModelAliases } = await import("../../providers/default-aliases");
  // One synchronous view per provider for this projection, including empty collision results.
  // Keep it request-local so later config or discovery changes cannot reuse stale aliases.
  const aliasViews = new Map<string, ReturnType<typeof effectiveModelAliases>>();
  const routedRows = uniqueCatalogModelsForRawPublicList(goOrdered)
    .filter(m => listAllows(m.provider, m.id))
    .map(m => {
    // Same rule as the anthropic branch: with the global fast switch on, a client
    // that has no Fast toggle is offered the fast identity directly. An operator
    // alias is an explicit decision and still wins.
    const fastModelId = cursorFastIdForListing?.(m.id, m.provider);
    const publicId = m.alias ?? `${m.provider}/${fastModelId ?? m.id}`;
    const isCombo = m.provider === "combo" && exactComboSlugs.has(publicId);
    const provider = config.providers[m.provider];
    let aliases = aliasViews.get(m.provider);
    if (provider && aliases === undefined) {
      aliases = effectiveModelAliases(config, provider, knownModelIdsForProvider(m.provider, provider, config), m.provider);
      aliasViews.set(m.provider, aliases);
    }
    const effective = aliases?.get(m.id);
    const effectiveId = !isCombo && !fastModelId && effective
      ? promoteAliasId(m.provider, m.id, effective.alias, catalogRowFastEligible(m)) ?? publicId
      : publicId;
    const row = {
      id: effectiveId,
      object: "model",
      created: 0,
      // This endpoint is an OpenAI-compatible inbound contract. Some clients use
      // owned_by as an adapter selector, so a virtual combo must name that wire
      // adapter rather than the internal catalog authority marker.
      owned_by: isCombo ? "openai" : (m.owned_by ?? m.provider),
      ...(isCombo ? { is_combo: true } : {}),
      ...(effective ? { alias_of: `${provider?.alias || m.provider}/${effective.alias}` } : {}),
      // When preferModelAliasIds promotes the alias to `id`, retain the original
      // provider/nativeId so clients that need the upstream identity can read it.
      ...(effectiveId !== publicId ? { native_id: publicId } : {}),
      ...grokEffortFields(m.reasoningEfforts ?? [], m.defaultReasoningEffort),
      ...modelCapabilityFields({
        supportsReasoning: m.supportsReasoning, supportsReasoningEffort: m.supportsReasoningEffort,
        supportsThinkingToggle: m.supportsThinkingToggle, defaultThinkingEnabled: m.defaultThinkingEnabled,
        reasoningEfforts: m.reasoningEfforts,
        // Use the post-cap window; the raw contextCap can exceed a model's real window.
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        inputModalities: m.inputModalities,
      }),
    };
    return expandCursorEffortRow(row, m.reasoningEfforts, config, {
      knownIds: effortRowKnownIds,
      table: cursorEffortTable,
      supportsReasoning: (m.reasoningEfforts ?? []).length > 0,
    }).flatMap(expanded => expandFastRow(
      expanded,
      expanded.id === row.id && catalogRowFastEligible(m),
      config,
      effortRowKnownIds,
    ));
  });
  const data = [
    ...visibleNatives
      .filter(id => listAllows(OPENAI_CODEX_PROVIDER_ID, id))
      .flatMap(id => expandedNativeModelRow(id)),
    ...visibleAccountNatives
      .filter(({ metadataId }) => listAllows(OPENAI_CODEX_PROVIDER_ID, metadataId))
      .flatMap(({ id, metadataId, policyId }) => expandedNativeModelRow(id, metadataId, policyId)),
    ...routedRows.flat(),
  ];
  return jsonResponse({ object: "list", data }, 200, req, policy);
}
