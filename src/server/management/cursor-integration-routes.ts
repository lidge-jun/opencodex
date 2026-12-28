/**
 * Read-only status for the Cursor integration card.
 *
 * Cursor Private Inference is configured inside Cursor (Settings > Models > Gateway), not by
 * this proxy: its settings live in a SQLite database the running app rewrites and its API key
 * in the OS keychain, both out of bounds for opencodex. So this route only answers the three
 * questions the dashboard needs — which Cursor builds are installed, what to paste into the
 * gateway form, and whether a Cursor client has actually called `/v1/models` since the proxy
 * started — plus which active models will show Cursor's Reasoning and Context controls.
 */
import { readRuntimePort } from "../../config/process-state";
import { filterCatalogVisibleModels, nativeContextLimits, nativeOpenAiContextTier, nativeReasoningEfforts, uniqueCatalogModelsForRawPublicList, visibleNativeSlugs } from "../../codex/catalog";
import { cursorLastSeen, type CursorSeen } from "../../integrations/cursor-seen";
import { detectCursorInstalls, type CursorInstall } from "../../integrations/cursor-detect";
import { buildCursorLocalInstallerHint, type CursorLocalInstallerHint } from "../../integrations/cursor-local-installer";
import { loadCursorEffortTable } from "../../integrations/cursor-effort-table";
import { configuredApiAuthToken, isApiAuthRequired, jsonResponse } from "../auth-cors";
import { localInferenceDestination } from "../../lib/local-destinations";
import { fetchAllModels } from "./shared";
import { predictCursorEffort } from "../models-capabilities";
import { expandCursorEffortRow, knownEffortRowIds } from "../effort-row";
import type { ManagementContext } from "./context";
import { unifiedIntegrationState, type UnifiedIntegrationState } from "../../integrations/unified-state";

export const CURSOR_GATEWAY_PLACEHOLDER_KEY = "opencodex-loopback";
export const CURSOR_GUIDE_URL = "https://lidge-jun.github.io/opencodex/guides/cursor-private-inference/";

export interface CursorIntegrationStatus {
  state?: UnifiedIntegrationState;
  unifiedState?: UnifiedIntegrationState;
  safetyState?: "absent" | "current";
  privateInference: { installed: boolean; path: string | null; version: string | null };
  regularCursor: { installed: boolean; path: string | null };
  gateway: { baseUrl: string; apiKeyMode: "credential" | "placeholder"; placeholder: string };
  lastSeen: CursorSeen | null;
  effortTable: { source: "bundle" | "static"; version: string | null; families: number | null };
  models: Array<{
    id: string;
    reasoning: string[] | null;
    family: string | null;
    tableLess: boolean;
    effortRows: string[];
    context: { defaultWindow: number; longWindow: number } | null;
  }>;
  guideUrl: string;
}

function pick(installs: CursorInstall[], build: CursorInstall["build"]): CursorInstall | undefined {
  return installs.find(install => install.build === build);
}

export async function buildCursorIntegrationStatus(
  ctx: Pick<ManagementContext, "config" | "deps"> & { url?: URL },
  installs: CursorInstall[] = detectCursorInstalls(),
): Promise<CursorIntegrationStatus> {
  const { config, deps } = ctx;
  const privateInference = pick(installs, "private-inference");
  const regular = pick(installs, "regular");
  const runtime = (deps.readRuntimePort ?? readRuntimePort)(process.pid);
  // The lifecycle-bound public port wins, then the PID-matched runtime record, then config.
  // A management-only ingress port must never become the Cursor gateway (#6598).
  const port = deps.liveListenPort?.() ?? runtime?.port ?? config.port;
  // Cursor runs on this machine, so the gateway URL it is told to paste is the LOCAL one: the
  // unauthenticated loopback listener when one is enabled, and otherwise the bind address on the
  // public port — 127.0.0.1 for a loopback or wildcard bind exactly as before, and the tailnet
  // or LAN address on a hub, where no loopback socket exists to paste (#4236).
  const gateway = localInferenceDestination(config, port ?? 10100);
  // apiKeyMode describes the admission rule of the destination just resolved, which on the
  // loopback listener is "no key needed" and on every other form is "a key is required".
  // Pasting one into the listener is harmless; omitting one on a bind that demands it is not.
  const credentialConfigured = !!configuredApiAuthToken(config)
    || (config.apiKeys ?? []).some(entry => !!entry.key.trim());
  const apiKeyMode = gateway.requiresAdmissionToken || isApiAuthRequired(config) || credentialConfigured
    ? "credential"
    : "placeholder";

  const limits = nativeContextLimits(config);
  // Same visibility rules as the raw /v1/models list Cursor will read: disabled models and
  // provider allowlists drop out here too, or the prediction shows rows Cursor never gets.
  const goModels = filterCatalogVisibleModels(await fetchAllModels(config), config);
  // supportsReasoning mirrors what the /v1/models row advertises (a non-empty ladder); the
  // gemini family withholds its control when it is false.
  const ids: Array<{ id: string; supportsReasoning: boolean; reasoningEfforts: readonly string[] }> = [
    ...visibleNativeSlugs(config).map(id => {
      const reasoningEfforts = nativeReasoningEfforts(id);
      return { id, supportsReasoning: reasoningEfforts.length > 0, reasoningEfforts };
    }),
    ...uniqueCatalogModelsForRawPublicList(goModels).map(model => ({
      id: model.alias ?? `${model.provider}/${model.id}`,
      supportsReasoning: (model.reasoningEfforts ?? []).length > 0,
      reasoningEfforts: model.reasoningEfforts ?? [],
    })),
  ];
  const table = (deps.loadCursorEffortTable ?? loadCursorEffortTable)(privateInference);
  const effortRowKnownIds = config.cursorEffortRows === true ? knownEffortRowIds(config) : undefined;
  const models = ids.map(({ id, supportsReasoning, reasoningEfforts }) => {
    const tier = nativeOpenAiContextTier(id, limits);
    const predicted = predictCursorEffort(id, table, supportsReasoning);
    return {
      id,
      reasoning: predicted.ladder,
      family: predicted.family,
      tableLess: predicted.ladder === null,
      effortRows: expandCursorEffortRow({ id }, reasoningEfforts, config, {
        knownIds: effortRowKnownIds,
        table,
        supportsReasoning,
      }).slice(1).map(row => row.id),
      context: tier ? { defaultWindow: tier.defaultWindow, longWindow: tier.longWindow } : null,
    };
  });
  const effortTable = table
    ? { source: "bundle" as const, version: table.version, families: table.families.length }
    : { source: "static" as const, version: null, families: null };

  // Only Private Inference can be pointed at this gateway.
  const installed = privateInference !== undefined;
  const seenRecently = cursorLastSeen() !== null
    && Date.now() - cursorLastSeen()!.at < 24 * 60 * 60 * 1000;
  const safetyState = seenRecently ? "current" as const : "absent" as const;
  return {
    state: unifiedIntegrationState({ safetyState, installed, pending: false }),
    unifiedState: unifiedIntegrationState({ safetyState, installed, pending: false }),
    safetyState,
    privateInference: {
      installed: privateInference !== undefined,
      path: privateInference?.path ?? null,
      version: privateInference?.version ?? null,
    },
    regularCursor: { installed: regular !== undefined, path: regular?.path ?? null },
    gateway: {
      baseUrl: `${gateway.origin}/v1`,
      apiKeyMode,
      placeholder: CURSOR_GATEWAY_PLACEHOLDER_KEY,
    },
    lastSeen: cursorLastSeen(),
    effortTable,
    models,
    guideUrl: CURSOR_GUIDE_URL,
  };
}

/**
 * The cursor-local installer the update channel advertises (#5679), resolved only on an explicit
 * user action. The status route above is polled while the Cursor tab is open and must stay
 * local, so the remote channel lookup lives behind its own route the dashboard calls from a
 * button, never on page load.
 */
export function resolveCursorLocalInstaller(
  installs: CursorInstall[] = detectCursorInstalls(),
  deps?: Parameters<typeof buildCursorLocalInstallerHint>[1],
): Promise<CursorLocalInstallerHint> {
  return buildCursorLocalInstallerHint({
    regularInstalled: pick(installs, "regular") !== undefined,
    privateInferenceInstalled: pick(installs, "private-inference") !== undefined,
  }, deps);
}

export async function handleCursorIntegrationRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  if (url.pathname === "/api/native-integrations/cursor" && req.method === "GET") {
    return jsonResponse(await buildCursorIntegrationStatus(ctx));
  }
  if (url.pathname === "/api/native-integrations/cursor/local-installer" && req.method === "GET") {
    return jsonResponse(await resolveCursorLocalInstaller());
  }
  return null;
}
