import { isAnthropicOAuthInstance, configuredAnthropicInstance } from "../../providers/anthropic-instance";
import type { OcxConfig } from "../../types";
import { DEFAULT_ACCOUNT_PRIORITY, MAX_ACCOUNT_PRIORITY, MIN_ACCOUNT_PRIORITY, parseAccountPriority } from "../../oauth/pool-kernel";
import { OAUTH_PROVIDERS } from "../../oauth";
import { setAnthropicAccountPriorityForInstance } from "../../oauth/store";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";

/**
 * Selection order for one Anthropic OAuth account. Same value contract as the Codex route
 * (`PUT /api/codex-auth/accounts/priority`): an integer in range, or null to reset. The order
 * lives on the account row, so the write shares the auth-store lock with the threshold override.
 */
export async function handleAnthropicAccountPriority(req: Request, config: OcxConfig): Promise<Response> {
  const body = await readManagementJsonBodyOr(req, {});
  if (!body || typeof body !== "object" || Array.isArray(body)) return jsonResponse({ error: "body must be an object" }, 400);
  const fields = body as Record<string, unknown>;
  const provider = fields.provider;
  if (typeof provider !== "string" || !isAnthropicOAuthInstance(provider)) return jsonResponse({ error: "account selection order requires Anthropic OAuth" }, 400);
  const definition = OAUTH_PROVIDERS[provider];
  const effectiveProvider = config.providers[provider]
    ?? definition?.resolveProviderConfig?.(config) ?? definition?.providerConfig;
  if (effectiveProvider?.authMode !== "oauth" || (provider === "anthropic2" && !configuredAnthropicInstance(config, provider))) {
    return jsonResponse({ error: "account selection order requires Anthropic OAuth" }, 400);
  }
  if (typeof fields.accountId !== "string" || !fields.accountId.trim()) return jsonResponse({ error: "missing accountId" }, 400);
  const priority = fields.priority === null ? DEFAULT_ACCOUNT_PRIORITY : parseAccountPriority(fields.priority);
  if (priority === null) {
    return jsonResponse({ error: `priority must be null or an integer ${MIN_ACCOUNT_PRIORITY}-${MAX_ACCOUNT_PRIORITY}` }, 400);
  }
  if (!await setAnthropicAccountPriorityForInstance(provider, fields.accountId, priority)) return jsonResponse({ error: "account not found" }, 404);
  return jsonResponse({ ok: true, provider, accountId: fields.accountId, priority });
}
