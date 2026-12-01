/**
 * Wire types for the Antigravity and agy connect routes
 * (src/server/management/gateway-client-routes.ts). Every note, override and refusal carries a
 * code; the page translates the code and never shows the server's English sentence.
 */
import { readJsonIfOk } from "../../fetch-json";

export type GatewayClientId = "antigravity" | "agy";
export type GatewayClientState = "connected" | "disconnected" | "drifted";
export type GatewayClientAction = "connect" | "disconnect";
export type GatewayNoteCode =
  | "restart-app" | "no-google-sign-in" | "agy-follows-app" | "settings-not-json" | "settings-not-object"
  | "no-restore-record" | "new-terminal" | "agy-version" | "windows-unverified" | "agy-env-exported";
export type GatewayOverrideCode = "admin-gateway" | "admin-unreadable" | "env-gateway";

export interface GatewayClientStatus {
  id: GatewayClientId;
  label: string;
  state: GatewayClientState;
  files: { path: string; role: string; exists: boolean }[];
  overrides: { source: "admin_settings" | "env"; code: GatewayOverrideCode; detail: string }[];
  notes: { code: GatewayNoteCode; text: string }[];
  defaultModel?: string;
}

/**
 * `reached` is false when the request never produced a readable answer from the proxy. A refusal
 * carries a `code`, with a home-relative `profilePath` for agy restore refusals;
 * a success carries what was done: `changed` and, for a disconnect, `restore`.
 */
export interface GatewayClientActionOutcome {
  reached: boolean;
  ok: boolean;
  code: string | null;
  message: string | null;
  profilePath: string | null;
  changed: boolean;
  restore: "exact" | "path-wise" | "none" | null;
}

export async function loadGatewayClients(apiBase: string, signal?: AbortSignal): Promise<GatewayClientStatus[] | null> {
  try {
    const response = await fetch(`${apiBase}/api/gateway-clients`, { signal });
    const body = await readJsonIfOk<{ clients?: unknown }>(response);
    return Array.isArray(body?.clients) ? body.clients as GatewayClientStatus[] : null;
  } catch {
    return null;
  }
}

type GatewayClientOverview = Partial<Record<GatewayClientId, { state: GatewayClientState; overridden: boolean }>>;

/** The overview only consumes known IDs and state. It neither stores nor displays paths and details. */
export async function loadGatewayClientOverview(apiBase: string, signal?: AbortSignal): Promise<GatewayClientOverview> {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const clients = await loadGatewayClients(apiBase, signal);
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  if (!clients) throw new Error("gateway client status unavailable");
  const result: GatewayClientOverview = {};
  const seen = new Set<GatewayClientId>();
  for (const client of clients) {
    if (!client || (client.id !== "antigravity" && client.id !== "agy")) continue;
    if (seen.has(client.id)) {
      delete result[client.id];
      continue;
    }
    seen.add(client.id);
    if (
      (client.state === "connected" || client.state === "disconnected" || client.state === "drifted")
      && Array.isArray(client.overrides)
    ) {
      // The connected agy function sets these variables itself, so an exported URL does not win.
      const wrapped = client.id === "agy" && client.state === "connected";
      const overridden = client.overrides.some(override => !(wrapped && override?.code === "env-gateway"));
      // The server reports settings it can't parse as disconnected, but the app may still read them.
      const unparsed = client.state === "disconnected" && Array.isArray(client.notes)
        && client.notes.some(note => note?.code === "settings-not-json" || note?.code === "settings-not-object");
      if (overridden || !unparsed) result[client.id] = { state: client.state, overridden };
    }
  }
  return result;
}

const RESTORES = new Set(["exact", "path-wise", "none"]);

type ActionBody = { ok?: unknown; code?: unknown; message?: unknown; profilePath?: unknown; changed?: unknown; restore?: unknown };

function actionOutcome(statusOk: boolean, body: ActionBody): GatewayClientActionOutcome {
  return {
    reached: true,
    ok: statusOk && body.ok === true,
    code: typeof body.code === "string" ? body.code : null,
    message: typeof body.message === "string" && body.message ? body.message : null,
    profilePath: typeof body.profilePath === "string" && body.profilePath.startsWith("~/") ? body.profilePath : null,
    changed: body.changed === true,
    restore: typeof body.restore === "string" && RESTORES.has(body.restore) ? body.restore as GatewayClientActionOutcome["restore"] : null,
  };
}

/** A refusal (409, 400, 404) carries its own code, so it is read rather than discarded. */
export async function runGatewayClientAction(
  apiBase: string,
  id: GatewayClientId,
  action: GatewayClientAction,
  model?: string,
): Promise<GatewayClientActionOutcome> {
  try {
    const response = await fetch(`${apiBase}/api/gateway-clients/${id}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(model ? { model } : {}),
    });
    if (!response.ok) {
      // A 4xx refusal may carry an action code. Other failure statuses have no action body.
      if (response.status < 400 || response.status >= 500) {
        return { reached: true, ok: false, code: null, message: null, profilePath: null, changed: false, restore: null };
      }
      return actionOutcome(false, await response.json() as ActionBody);
    }
    return actionOutcome(true, await response.json() as ActionBody);
  } catch {
    return { reached: false, ok: false, code: null, message: null, profilePath: null, changed: false, restore: null };
  }
}
