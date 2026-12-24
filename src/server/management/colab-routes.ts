/**
 * Management routes of the optional Google Colab feature. Signing in and out uses the shared
 * `/api/oauth/*` routes. Loaded on request only, so a user without Colab never runs `src/colab/`.
 */
import { ColabSettingsError, importColabClient, readColabClient, removeColabClient, summarizeColabClient } from "../../colab/state";
import { collectColabStatus } from "../../colab/status";
import { emailMaskingEnabled } from "../../lib/privacy";
import { getLoginStatus } from "../../oauth/index";
import { GOOGLE_COLAB_PROVIDER_ID } from "../../providers/login-only";
import { jsonResponse } from "../auth-cors";
import { isJsonObject, readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";

/** The browser step started with the stored client, so replacing it now would waste that sign-in. */
function signInRunningResponse(): Response | null {
  return getLoginStatus(GOOGLE_COLAB_PROVIDER_ID).status === "pending"
    ? jsonResponse({ error: "A Google Colab sign-in is running. Finish or cancel it first.", code: "sign_in_running" }, 409)
    : null;
}

/** `change` answers whether it changed anything. A refusal carries fixed text, never file content. */
function clientChangeResponse(change: () => boolean): Response {
  try {
    const changed = change();
    return jsonResponse({ ok: true, changed, client: summarizeColabClient(readColabClient()) });
  } catch (error) {
    if (error instanceof ColabSettingsError) return jsonResponse({ error: error.message, code: error.code }, error.httpStatus);
    throw error;
  }
}

export async function handleColabRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;

  if (url.pathname === "/api/colab" && req.method === "GET") {
    return jsonResponse(await collectColabStatus({ maskEmails: emailMaskingEnabled(config), signal: req.signal }));
  }

  if (url.pathname === "/api/colab/client" && req.method === "PUT") {
    const body = await readManagementJsonBodyOr(req, null);
    if (!isJsonObject(body) || typeof body.clientFile !== "string") {
      return jsonResponse({ error: "clientFile must be the text of the client file downloaded from Google Cloud", code: "invalid_body" }, 400);
    }
    const text = body.clientFile;
    return signInRunningResponse() ?? clientChangeResponse(() => importColabClient(text));
  }

  if (url.pathname === "/api/colab/client" && req.method === "DELETE") {
    return signInRunningResponse() ?? clientChangeResponse(removeColabClient);
  }

  return null;
}
