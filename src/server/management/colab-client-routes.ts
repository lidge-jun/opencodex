/**
 * Which coding agents can use Google Colab: the state per client, connecting and disconnecting.
 * Loaded on request only. The dashboard uses these routes; `ocx colab connect` does the same work in
 * its own process, so that the client folders set in the user's terminal count.
 */
import { ColabClientError, connectColabClient, disconnectColabClient, isColabClientId, listColabClients, type ColabClientChange } from "../../colab/client-connect";
import type { McpClientOptions } from "../../integrations/mcp-client-config";
import { jsonResponse } from "../auth-cors";
import { isJsonObject, readOptionalManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { hasHumanDashboardSession } from "./consent-session";
import type { ManagementContext } from "./context";

let clientOptions: McpClientOptions | undefined;
/** Test seam: the folders of a pretend user. The real ones are never used under a test. */
export function setColabClientOptionsForTests(options: McpClientOptions | undefined): void {
  clientOptions = options;
}

function changeResponse(change: () => ColabClientChange): Response {
  try {
    return jsonResponse({ ok: true, ...change() });
  } catch (error) {
    if (error instanceof ColabClientError) return jsonResponse({ error: error.message, code: error.code }, error.httpStatus);
    throw error;
  }
}

/** Undefined keeps the recorded folders. Null means that the body has another form. */
async function readRoots(req: Request): Promise<string[] | undefined | null> {
  let body: unknown;
  try {
    body = await readOptionalManagementJsonBody(req);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return null;
  }
  if (!isJsonObject(body)) return null;
  const { roots } = body;
  if (roots === undefined) return undefined;
  return Array.isArray(roots) && roots.every((root): root is string => typeof root === "string" && root.trim() !== "") ? roots : null;
}

export async function handleColabClientRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;

  if (url.pathname === "/api/colab/clients" && req.method === "GET") {
    return jsonResponse({ clients: listColabClients(clientOptions) });
  }

  const id = /^\/api\/colab\/clients\/([a-z-]{1,40})$/.exec(url.pathname)?.[1];
  if (id === undefined || (req.method !== "PUT" && req.method !== "DELETE")) return null;
  // A connection can replace the client's workspace roots. The CLI edits its own files locally.
  if (!hasHumanDashboardSession(ctx)) {
    return jsonResponse({ error: "Use the dashboard or your own local terminal to manage Colab connections.", code: "operator_required" }, 403);
  }
  if (!isColabClientId(id)) return jsonResponse({ error: "OpenCodex cannot connect a client of this name.", code: "client_unknown" }, 404);
  if (req.method === "DELETE") return changeResponse(() => disconnectColabClient(id, clientOptions));
  const roots = await readRoots(req);
  if (roots === null) return jsonResponse({ error: "roots must be a list of folder paths", code: "invalid_body" }, 400);
  return changeResponse(() => connectColabClient(id, { ...clientOptions, ...(roots === undefined ? {} : { roots }) }));
}
