import { ColabClientError, connectColabClient, disconnectColabClient, isColabClientId, listColabClients, type ColabClientChange } from "../../colab/client-connect";
import { jsonResponse } from "../auth-cors";
import { isJsonObject, readOptionalManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { hasHumanDashboardSession } from "./consent-session";
import type { ManagementContext } from "./context";

function changeResponse(change: () => ColabClientChange): Response {
  try {
    return jsonResponse({ ok: true, ...change() });
  } catch (error) {
    if (error instanceof ColabClientError) return jsonResponse({ error: error.message, code: error.code }, error.httpStatus);
    throw error;
  }
}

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
  const clientOptions = ctx.deps.colabClientOptions;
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
