import { journalOwner } from "../codex/journal";
import { diagnoseCodexShim, installCodexShimAsync, uninstallCodexShimAsync } from "../codex/shim";
import { readManagementJsonBody } from "../server/management/body";
import { DecompressedBodyTooLargeError } from "../server/request-decompress";
import type { OcxClientConnectionConfig } from "../types";
import { disconnectClient, syncConnectedClient } from "./connect";
import { linkHomeName } from "./link-home";
import { isLinkConnection, readClientConnectionState, sameClientConnectionOwner, type ClientConnectionState } from "./state";

export type HubReachability = "unknown" | "online" | "offline" | "unauthorized";

export interface MachineStatusV1 {
  mode: "client";
  connected: true;
  machineBase: string;
  sharedBase: string;
  sharedServerOrigin: string;
  managementTransport: "direct" | "relay";
  /** Present when this listener's relay can check an expected target before forwarding. */
  relayTargetCheck?: "expected-target-v1";
  apiKeyId: string;
  protocolVersion: 1;
  connectedAt: string;
  catalogSyncedAt?: string;
  hubReachability: HubReachability;
  /** Present only on a Remote Link Child: the dashboard shows "managed by Home <name>". */
  link?: { linkId: string; home: string | null; readOnly: true };
}

export interface MachineApiDeps {
  sync: typeof syncConnectedClient;
  disconnect: typeof disconnectClient;
  scheduleStandaloneRecycle: (disconnectedTokenFingerprint: string) => void;
  hubReachability?: () => HubReachability;
  setHubReachability?: (value: HubReachability) => void;
  /** Link mode: the Home's name as this listener knows it (sidecar alias or recorded host name). */
  linkHomeName?: () => string | null;
  /** The saved connection; a scheduled route-intent sync can change its selection while this runs. */
  readConnection?: () => ClientConnectionState;
}

const defaultDeps: MachineApiDeps = {
  sync: syncConnectedClient,
  disconnect: disconnectClient,
  scheduleStandaloneRecycle: () => {},
};

function strictObject(value: unknown, allowed: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return Object.keys(record).every(key => allowed.includes(key)) ? record : null;
}

async function jsonBody(req: Request): Promise<unknown | Response> {
  try {
    return await readManagementJsonBody(req);
  } catch (error) {
    if (error instanceof DecompressedBodyTooLargeError) return Response.json({ error: "request body too large" }, { status: 413 });
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
}

function statusPayload(req: Request, state: OcxClientConnectionConfig, deps: MachineApiDeps): MachineStatusV1 {
  const machineBase = new URL(req.url).origin;
  // A link Child's management URL is the tunnel, whose hub-link ingress serves no /api/* and no
  // session bootstrap. Its dashboard therefore uses this listener's relay base: the browser holds
  // only this listener's session, and the listener relays allowlisted reads to the Home with the
  // link key (#6957, src/client/link-management-relay.ts).
  const linkMode = isLinkConnection(state);
  const relay = linkMode || state.managementTransport === "relay";
  return {
    mode: "client",
    connected: true,
    machineBase,
    sharedBase: relay ? `${machineBase}/api/machine/hub-relay` : state.managementUrl,
    sharedServerOrigin: linkMode ? machineBase : state.managementUrl,
    managementTransport: relay ? "relay" : state.managementTransport,
    ...(relay && !linkMode ? { relayTargetCheck: "expected-target-v1" as const } : {}),
    apiKeyId: state.apiKeyId,
    protocolVersion: state.protocolVersion,
    connectedAt: state.connectedAt,
    ...(state.catalogSyncedAt ? { catalogSyncedAt: state.catalogSyncedAt } : {}),
    hubReachability: deps.hubReachability?.() ?? "unknown",
    ...(linkMode && state.link
      ? { link: { linkId: state.link.linkId, home: deps.linkHomeName ? deps.linkHomeName() : linkHomeName(state), readOnly: true as const } }
      : {}),
  };
}

export async function handleMachineApi(
  req: Request,
  url: URL,
  state: OcxClientConnectionConfig,
  injected: MachineApiDeps = defaultDeps,
): Promise<Response | null> {
  const deps = { ...defaultDeps, ...injected };
  const readMethod = req.method === "GET" || req.method === "HEAD";
  if (url.pathname === "/api/machine/status" && readMethod) {
    return Response.json(statusPayload(req, state, deps), { headers: { "Cache-Control": "no-store" } });
  }
  if (url.pathname === "/api/machine/clients" && readMethod) {
    // A Link Child's route-intent tick rewrites the saved selection after this listener started.
    // Report the saved one while it still belongs to the connection this listener serves.
    const current = (deps.readConnection ?? readClientConnectionState)();
    const selected = current.kind === "connected" && sameClientConnectionOwner(current.value, state)
      ? current.value.selectedClients : state.selectedClients;
    return Response.json({
      selectedClients: [...selected],
      journalOwner: journalOwner(),
      shim: diagnoseCodexShim(),
    }, { headers: { "Cache-Control": "no-store" } });
  }
  if (url.pathname === "/api/machine/sync" && req.method === "POST") {
    const body = await jsonBody(req);
    if (body instanceof Response) return body;
    const input = strictObject(body, ["restartCodex"]);
    if (!input || (input.restartCodex !== undefined && typeof input.restartCodex !== "boolean")) {
      return Response.json({ error: "invalid sync request" }, { status: 400 });
    }
    try {
      // `connection` is the full saved connection (token fingerprint, prior catalog) for local
      // callers; it is not part of this response.
      const { connection: _connection, ...result } = await deps.sync(
        input.restartCodex === undefined ? {} : { restartCodex: input.restartCodex },
      );
      deps.setHubReachability?.("online");
      // A sync whose journal handover failed is not complete: a supervised restart could undo it.
      if (result.journalHandoverFailed) {
        return Response.json({ success: false, ...result, error: "Codex routing was applied, but the Codex journal could not be handed to this connection; sync again, and if it repeats, sync once more after the next OpenCodex restart." }, { status: 409 });
      }
      return Response.json({ success: true, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : "client sync failed";
      deps.setHubReachability?.(/unauthor/i.test(message) ? "unauthorized" : "offline");
      return Response.json({ success: false, error: message }, { status: 502 });
    }
  }
  if (url.pathname === "/api/machine/shim" && readMethod) {
    return Response.json(diagnoseCodexShim(), { headers: { "Cache-Control": "no-store" } });
  }
  if (url.pathname === "/api/machine/shim" && req.method === "POST") {
    const body = await jsonBody(req);
    if (body instanceof Response) return body;
    const input = strictObject(body, ["action"]);
    if (!input || (input.action !== "install" && input.action !== "repair" && input.action !== "uninstall")) {
      return Response.json({ error: "action must be install, repair, or uninstall" }, { status: 400 });
    }
    try {
      const result = input.action === "uninstall" ? await uninstallCodexShimAsync() : await installCodexShimAsync();
      // 200 either way so the dashboard re-reads the shim diagnosis; a refusal is not a success.
      return Response.json({ success: !result.refused, action: input.action, result, shim: diagnoseCodexShim() });
    } catch (error) {
      return Response.json({ success: false, error: error instanceof Error ? error.message : "shim action failed" }, { status: 409 });
    }
  }
  if (url.pathname === "/api/machine/disconnect" && req.method === "POST") {
    const body = await jsonBody(req);
    if (body instanceof Response) return body;
    const input = strictObject(body, ["keepCatalog"]);
    if (!input || (input.keepCatalog !== undefined && typeof input.keepCatalog !== "boolean")) {
      return Response.json({ error: "invalid disconnect request" }, { status: 400 });
    }
    try {
      const result = await deps.disconnect(input.keepCatalog === undefined ? {} : { keepCatalog: input.keepCatalog });
      deps.scheduleStandaloneRecycle(state.tokenFingerprint);
      return Response.json({ success: true, ...result }, { status: 202 });
    } catch (error) {
      return Response.json({ success: false, error: error instanceof Error ? error.message : "disconnect failed" }, { status: 409 });
    }
  }
  return null;
}
