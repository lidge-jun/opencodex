import {
  cancelQwenCliLogin,
  getQwenCliStatus,
  installQwenCli,
  loginQwenCli,
  logoutQwenCli,
} from "../../providers/quota/qwen-cli-account";
import { clearProviderQuotaCache } from "../../providers/quota";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";

export const QWEN_CLI_ROUTE = "/api/qwen-cloud/cli";

/**
 * Dashboard setup for the Qwen Cloud Token Plan quota. Admission is the management API's own, as for
 * `/api/oauth/login`: signing in still needs a person to approve the link on Qwen Cloud's page.
 */
export async function handleQwenCliRoutes(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.url.pathname !== QWEN_CLI_ROUTE) return null;
  const reply = (body: unknown, status = 200) => jsonResponse(body, status, ctx.req, ctx.config);
  if (ctx.req.method === "GET") return reply(await getQwenCliStatus());
  if (ctx.req.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
  const body = await readManagementJsonBodyOr(ctx.req, null);
  const action = body && typeof body === "object" && "action" in body ? body.action : undefined;
  if (action === "install") void installQwenCli();
  // The link takes several CLI calls; the dashboard polls for it instead of waiting on this request.
  else if (action === "login") void loginQwenCli();
  else if (action === "cancel") cancelQwenCliLogin();
  else if (action === "logout") {
    await logoutQwenCli();
    clearProviderQuotaCache();
  } else return reply({ error: "invalid_request" }, 400);
  return reply(await getQwenCliStatus(), action === "install" || action === "login" ? 202 : 200);
}
