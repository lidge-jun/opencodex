/** Local CLI reads/applies never relay management writes from a Child to its Home. */
import { readClientConnectionState } from "../client/state";
import { withLinkApply } from "../client/link-home";
import { projectHomeRouteIntent, ROUTE_CLIENT_IDS, type RouteClientId, type RouteClientIntent, type RouteClientOutcome } from "../link/route-intent";
import { HomeAsideIntentDerivationError, initializeHomeRouteIntentDefaults, readHomeRouteIntentState, readHomeRouteIntentStateAsideTolerant } from "./home-route-intent";
import { captureHomeRouteDefaults } from "./home-route-capture";
import { routeToAsideUnresolved, routeToDeviceStatus, type RouteToDeviceStatus, type RouteToStatus } from "./route-to-status";
import { withDurableRouteNativeSettings } from "./route-to-live-settings";
import { dropLegacyHomeNativeOverrides, readRouteIntentState, type RouteIntentState } from "./route-intent-state";
import { readLocalRouteIntentOff, readRouteIntentReceipt, setLocalRouteIntentOff } from "../integrations/route-intent";
import type { LinkChildContext } from "../cli/link-child";
import type { OcxConfig } from "../types";

/**
 * The Home's status row. Existing Aside ownership without stable userIds and no saved Home Aside
 * decision is reported as unresolved Aside (with `HOME_ASIDE_UNRESOLVED_MESSAGE` in the response)
 * and every other client as usual, so a full sync that left Aside alone can still report the rest.
 */
export function readHomeRouteToStatus(config: OcxConfig, version: string): RouteToDeviceStatus {
  const local = withDurableRouteNativeSettings(config);
  const { state, asideUnresolved } = readHomeRouteIntentStateAsideTolerant(local);
  const document = projectHomeRouteIntent(local, version, "home", state);
  const receipt = readRouteIntentReceipt();
  const status = routeToDeviceStatus("home", "home", document, receipt?.outcomes ?? [], receipt?.appliedRouteIntentDigest ?? null);
  return asideUnresolved && state.devices.home?.aside === undefined ? routeToAsideUnresolved(status) : status;
}

/** What a full Home sync tells the person when it leaves Aside alone. */
export const HOME_ASIDE_UNRESOLVED_MESSAGE = "Aside was left unchanged on this Home: its existing Aside profiles have no stable userIds in Aside's accounts.json, so route intent cannot name them. Repair the manifest, or decide Aside for the Home with ocx route to aside on|off --device home.";

/** `onlyClient` is the client a single Home write decides: only that client is materialized on the Home. */
export async function syncHomeRouteTo(config: OcxConfig, version: string, overwriteConflict = false, overwriteClient?: RouteClientId, commit?: () => void,
  deps: { loadModels?: typeof import("../server/management/model-rows").loadExportModels; materialize?: typeof import("../client/route-intent-apply").materializeLocalRouteIntent;
    onlyClient?: RouteClientId; onlyIntent?: () => RouteClientIntent | undefined; onAsideUnresolved?: (message: string) => void;
    homeAsideDecision?: boolean } = {}): Promise<RouteClientOutcome[]> {
  return withLinkApply(async () => {
    commit?.();
    const local = withDurableRouteNativeSettings(config);
    // A Home-only Aside decision never needs the Children's Aside default; only a write that sets
    // that default (or a full sync reading it) does.
    const leaveAside = deps.homeAsideDecision === true || deps.onlyClient === undefined || deps.onlyClient !== "aside";
    let asideUnresolved = false;
    // The Home's own apply is Home-only: it captures the Children's native defaults only once the Home
    // has a link.
    const homeAsideSaved = readRouteIntentState().devices.home?.aside !== undefined;
    try {
      if (homeAsideSaved) captureHomeRouteDefaults(undefined, { whenLinked: true });
      else initializeHomeRouteIntentDefaults(local, version, undefined, { whenLinked: true });
    }
    catch (error) {
      if (!(error instanceof HomeAsideIntentDerivationError) || !leaveAside) throw error;
      // Save what can be saved: the native defaults, never a guessed Aside default.
      captureHomeRouteDefaults(undefined, { whenLinked: true });
      asideUnresolved = true;
    }
    dropLegacyHomeNativeOverrides();
    const decidedIntent = deps.onlyIntent?.();
    let state;
    try { state = readHomeRouteIntentState(local); }
    catch (error) {
      if (!(error instanceof HomeAsideIntentDerivationError) || !leaveAside) throw error;
      asideUnresolved = true;
      // A placeholder so the document is complete; Aside is excluded from materialization below.
      // This placeholder is never saved as a default.
      const pinned: RouteIntentState = readRouteIntentState();
      pinned.defaults.aside = { enabled: false };
      state = readHomeRouteIntentState(local, { state: pinned });
    }
    if (asideUnresolved && (state.devices.home?.aside !== undefined || readRouteIntentState().defaults.aside !== undefined)) asideUnresolved = false;
    const document = projectHomeRouteIntent(local, version, "home", state,
      { decidedClient: deps.onlyClient, ...(decidedIntent ? { decidedIntent } : {}) });
    const { loadExportModels } = await import("../server/management/model-rows");
    const { materializeLocalRouteIntent } = await import("../client/route-intent-apply");
    const materialize = deps.materialize ?? materializeLocalRouteIntent;
    const only = deps.onlyClient !== undefined ? [deps.onlyClient]
      : asideUnresolved ? ROUTE_CLIENT_IDS.filter(client => client !== "aside") : undefined;
    // A single-client write keeps the other clients' last proven outcomes in the Home receipt.
    const scope = only ? { retainSkippedOutcomes: true, ...(deps.onlyClient ? { decidedClient: deps.onlyClient } : {}) } : {};
    const off = ROUTE_CLIENT_IDS.filter(client => !document.clients[client].enabled && (!only || only.includes(client)));
    // Disabling needs no catalog. The off pass keeps the receipt's last served roster, so a decision
    // that only turns clients off completes here without waiting for unrelated model discovery.
    const previousModels = readRouteIntentReceipt()?.models ?? [];
    const offReceipt = await materialize(local, document, previousModels, { overwriteConflict, overwriteClient, onlyClients: off, ...scope });
    if (only && only.every(client => off.includes(client))) {
      if (asideUnresolved) deps.onAsideUnresolved?.(HOME_ASIDE_UNRESOLVED_MESSAGE);
      return asideUnresolved ? offReceipt.outcomes.filter(row => row.client !== "aside") : offReceipt.outcomes;
    }
    const receipt = await materialize(local, document, await (deps.loadModels ?? loadExportModels)(local), { overwriteConflict, overwriteClient,
      ...(only ? { onlyClients: only } : {}), ...scope });
    if (asideUnresolved) deps.onAsideUnresolved?.(HOME_ASIDE_UNRESOLVED_MESSAGE);
    return asideUnresolved ? receipt.outcomes.filter(row => row.client !== "aside") : receipt.outcomes;
  });
}

function assertChild(context: LinkChildContext): void {
  const state = readClientConnectionState();
  if (state.kind !== "connected" || state.value.transport !== "link" || state.value.link?.linkId !== context.linkId) {
    throw new Error("The Remote Link connection changed; retry against the current device");
  }
}

export function readLocalRouteToStatus(context: LinkChildContext): RouteToStatus {
  assertChild(context);
  const receipt = readRouteIntentReceipt();
  if (!receipt) throw new Error("This Child has no recorded route intent. Run ocx route to sync to read and apply its Home intent");
  const stale = receipt.outcomes.filter(row => row.outcome === "stale").map(row => row.client);
  return { schema: "ocx.route-to/1", devices: [routeToDeviceStatus(context.linkId, "this", receipt.document,
    receipt.outcomes, receipt.appliedRouteIntentDigest, readLocalRouteIntentOff())],
    ...(receipt.catalogPending || stale.length ? { deferred: { reason: "intent_or_catalog_pending" as const, clients: stale } } : {}) };
}

export async function syncLocalRouteTo(context: LinkChildContext, overwriteConflict = false,
  deps: { sync?: typeof import("../client/connect").syncConnectedClient } = {}): Promise<RouteToStatus> {
  assertChild(context);
  const { syncConnectedClient } = await import("../client/connect");
  const result = await (deps.sync ?? syncConnectedClient)({ expect: { kind: "link", linkId: context.linkId }, overwriteConflict });
  const status = readLocalRouteToStatus(context);
  if (result.stale) status.deferred ??= { reason: "intent_or_catalog_pending", clients: status.devices[0]!.clients.filter(row => row.applied === "stale").map(row => row.client) };
  return status;
}

export async function setLocalRouteToOff(context: LinkChildContext, client: RouteClientId, off: boolean): Promise<RouteToStatus> {
  await withLinkApply(async () => {
    assertChild(context);
    setLocalRouteIntentOff(client, off);
  });
  // The existing sync takes the lifecycle/config locks and checks the pinned connection again.
  return syncLocalRouteTo(context);
}
