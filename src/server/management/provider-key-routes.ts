/**
 * Provider API-key pool and dashboard data-key routes.
 *
 * OAuth account login stays in oauth-account-routes.ts, which re-exports
 * the shared issuance helpers.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { hasOwnProvider, isValidProviderName, saveConfigPreservingClaudeCode } from "../../config";
import { isCodexAppServerProvider } from "../../config/schema/codex-app-server-references";
import { assertPersistedConfigNotNewer } from "../../config/persisted-mutation";
import { isConfigWriteRefusal } from "../../config/write-refusal";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { getKeyCooldownUntil } from "../../providers/api-key-cooldowns";
import { rosterCircuits } from "./roster-circuits";
import { deriveAccountCircuitState } from "../../providers/account-pool/unified-pool-contract";
import { clearProviderQuotaCache, fetchProviderApiKeyQuotas, providerApiKeyQuotaMode } from "../../providers/quota";
import type { OcxApiKeyEntry, OcxConfig } from "../../types";
import { AUTH_MATRIX, jsonResponse } from "../auth-cors";
import { applyApiKeyPolicyInput, type ApiKeyPolicy } from "../api-key-budgets/policy";
import { acceptMissingApiKeyBudgetUsage, apiKeyBudgetHistoryState } from "../api-key-budgets/runtime";
import { apiKeyPolicyView } from "../api-key-budgets/view";
import { buildApiAccessEndpoints } from "./api-access";
import {
  abortApiKeyRotation,
  commitApiKeyRotation,
  hasExpiredApiKeyRotation,
  removeExpiredApiKeyRotations,
  startApiKeyRotation,
} from "./api-key-rotation";
import { readManagementJsonBody, readManagementJsonBodyOr, rethrowManagementBodyTooLarge, readManagementJsonFields } from "./body";
import type { ManagementContext } from "./context";
import { commitProviderPatch } from "./provider-patch-transaction";
import { isPlainRecord } from "./shared";

async function readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await readManagementJsonBody(req);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return null;
  }
}

/**
 * The single place key-name rules live. The config read schema is deliberately
 * permissive so an existing config can never become unloadable; this is the write
 * boundary that keeps new junk out. A non-string name used to reach `.trim()` and
 * throw.
 */
function validateKeyName(
  raw: unknown,
  opts: { required: boolean },
): { value: string } | { error: string } {
  if (raw === undefined || raw === null) {
    return opts.required ? { error: "name required" } : { value: "" };
  }
  if (typeof raw !== "string") return { error: "name must be a string" };
  // Check the RAW string: trimming first would silently accept "deploy\n" by
  // deleting the very character being rejected.
  if (/[\u0000-\u001f\u007f]/.test(raw)) return { error: "invalid name" };
  const value = raw.trim();
  if (opts.required && !value) return { error: "name required" };
  if (value.length > 64) return { error: "name too long" };
  return { value };
}

export type IssuedApiKey = Pick<OcxApiKeyEntry, "id" | "name" | "key" | "createdAt">;

/** Shared one-time data-key issuance used by the dashboard and link transactions. */
export function issueApiKeyInProcess(config: OcxConfig, name: string, reservedId?: string, policy: Partial<ApiKeyPolicy> = {}): IssuedApiKey {
  const checked = validateKeyName(name, { required: true });
  if ("error" in checked) throw new Error(checked.error);
  // An operation journal reserves the id before it issues the key, so a crash can be matched to it later.
  if (reservedId !== undefined && (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(reservedId) || (config.apiKeys ?? []).some(key => key.id === reservedId))) {
    throw new Error("The reserved key id is invalid or already in use.");
  }
  const entry: IssuedApiKey = {
    id: reservedId ?? randomUUID(),
    name: checked.value,
    key: `ocx_data_${randomBytes(20).toString("hex")}`,
    createdAt: new Date().toISOString(),
  };
  const previous = config.apiKeys;
  // The policy is part of the first write, so the key never exists without the limits it was
  // created with.
  config.apiKeys = [...(previous ?? []), { ...entry, ...policy }];
  try {
    saveConfigPreservingClaudeCode(config);
    reconcileLiveStateStores();
  } catch (error) {
    config.apiKeys = previous;
    throw error;
  }
  return entry;
}

/** Revoke and persist one data key; callers can retain their own record on false. */
export function revokeApiKeyInProcess(config: OcxConfig, id: string): boolean {
  const before = config.apiKeys ?? [];
  if (!before.some(key => key.id === id)) return false;
  config.apiKeys = before.filter(key => key.id !== id);
  try {
    saveConfigPreservingClaudeCode(config);
    reconcileLiveStateStores();
  } catch (error) {
    config.apiKeys = before;
    throw error;
  }
  return true;
}

/**
 * The key pool reports a config it could not write like a key it does not know. Name a file from a later build
 * instead: a caller limited to switching accounts skips the early check, and the file can change after it.
 */
function keyChangeFailed(error: string, status: number): Response {
  assertPersistedConfigNotNewer();
  return jsonResponse({ error }, status);
}

export async function handleProviderKeyRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, principal } = ctx;
  // Multi-key pool for API-key providers (same GUI dropdown as OAuth multiauth): list masked
  // keys, add one (upserts + activates), switch the active key, or remove one. `apiKey` always
  // mirrors the active entry so routing is untouched.
  if (url.pathname === "/api/providers/keys" && req.method === "GET") {
    const name = (url.searchParams.get("name") ?? "").trim();
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    const { listProviderApiKeys } = await import("../../providers/api-keys");
    const projectKeys = () => {
      const listed = listProviderApiKeys(config, name);
      const provider = config.providers[name];
      const quotaMode = provider ? providerApiKeyQuotaMode(name, provider) : "unsupported";
      const now = Date.now();
      // #8397: say why a balance is unknown; a destination without a reader has no balance source.
      return { ...listed, keys: listed.keys.map(key => {
        const cooldownUntil = getKeyCooldownUntil(name, key.id, now);
        return {
          ...key,
          quotaMode,
          ...(cooldownUntil !== null ? { cooldownUntil } : {}),
          circuitState: deriveAccountCircuitState({ cooldownUntilMs: cooldownUntil, now }),
          ...(quotaMode === "unsupported" ? { quotaUnknownReason: "no_balance_source" as const } : {}),
        };
      }) };
    };
    const initial = projectKeys();
    if (url.searchParams.get("quota") !== "1" || !initial.keys.some(key => key.quotaMode === "probe")) {
      return jsonResponse({ ...initial, ...rosterCircuits(req, config, name, initial.keys) });
    }
    const rows = await fetchProviderApiKeyQuotas(config, name, url.searchParams.get("refresh") === "1");
    const byId = new Map(rows.map(row => [row.keyId, row]));
    const current = projectKeys();
    return jsonResponse({
      activeId: current.activeId,
      ...rosterCircuits(req, config, name, current.keys),
      keys: current.keys.map(key => {
        const row = byId.get(key.id);
        if (key.quotaMode !== "probe") return key;
        // A key added while the read was in flight was never read.
        if (!row) return { ...key, quotaUnknownReason: "not_read" };
        if (!row.isCurrent()) return { ...key, quota: null, quotaUnavailable: true, quotaUnknownReason: "not_read" };
        const readAt = row.readAt === undefined ? {} : { quotaReadAt: row.readAt };
        // A successful read with no meterable balance (authoritative empty) still names why it is unknown.
        const reason = row.unavailable ? (row.readAt === undefined ? "not_read" : "read_failed")
          : row.quota === null && row.readAt !== undefined ? "not_reported" : undefined;
        // Internal identity/epoch checks never enter the JSON DTO.
        return { ...key, quota: row.quota, quotaUnavailable: row.unavailable === true, ...readAt,
          ...(reason ? { quotaUnknownReason: reason } : {}) };
      }),
    });
  }
  if (url.pathname === "/api/providers/keys" && req.method === "POST") {
    const body = await readManagementJsonFields(req) as { name?: string; key?: string; label?: string };
    const name = (body.name ?? "").trim();
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    if (isCodexAppServerProvider(name, config.providers[name])) {
      return jsonResponse({ error: "Codex (App Server) uses isolated named CODEX_HOME profiles and does not accept API keys." }, 400);
    }
    if (typeof body.key !== "string" || !body.key.trim()) return jsonResponse({ error: "key is required" }, 400);
    const { addProviderApiKey } = await import("../../providers/api-keys");
    const result = addProviderApiKey(config, name, body.key, body.label);
    if ("error" in result) return keyChangeFailed(result.error, 400);
    const { clearModelCache } = await import("../../codex/model-cache");
    clearModelCache(name);
    const { clearProviderQuotaCache } = await import("../../providers/quota");
    clearProviderQuotaCache();
    const { clearKeyCooldowns, forgetApiKeyRotationCursor } = await import("../../providers/key-failover");
    clearKeyCooldowns(name); // manual key management resets 429 cooldown state
    // ...and the rotation cursor with it. A cursor that predates the operator's choice would
    // hand the next proactive pick straight back to whichever key the pool had reached.
    forgetApiKeyRotationCursor(name);
    return jsonResponse({ ok: true, id: result.id }, 201);
  }
  // Opt-in OS keychain storage (#1221): move the active key and pool into the OS credential
  // store (config keeps references), or restore plaintext. Store verifies the keychain before
  // touching config so an unavailable store refuses instead of half-migrating.
  if (url.pathname === "/api/providers/keychain" && req.method === "GET") {
    const name = (url.searchParams.get("name") ?? "").trim();
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    const { probeProviderKeychain, providerKeyStoreKind } = await import("../../providers/key-store");
    const probe = probeProviderKeychain();
    return jsonResponse({
      name,
      store: providerKeyStoreKind(config.providers[name]),
      keychainAvailable: probe.available,
      ...(probe.available ? {} : { keychainUnavailableReason: probe.reason }),
    });
  }
  if (url.pathname === "/api/providers/keychain" && req.method === "POST") {
    const body = await readManagementJsonFields(req) as { name?: unknown; action?: unknown };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    if (body.action !== "store" && body.action !== "restore") return jsonResponse({ error: "action must be store or restore" }, 400);
    const { storeProviderKeyInKeychain, restoreProviderKeyFromKeychain, providerKeyStoreKind } = await import("../../providers/key-store");
    const result = body.action === "store"
      ? storeProviderKeyInKeychain(config, name)
      : restoreProviderKeyFromKeychain(config, name);
    if (!result.ok) return jsonResponse({ error: result.error }, result.status);
    (await import("../../providers/passive-key-observation")).clearPassiveKeyLimits(name);
    const { clearProviderQuotaCache } = await import("../../providers/quota");
    clearProviderQuotaCache();
    return jsonResponse({ ...result, name, store: providerKeyStoreKind(config.providers[name]) });
  }
  if (url.pathname === "/api/providers/keys/pause" && req.method === "PUT") {
    const body = await readManagementJsonBodyOr(req, {});
    if (!isPlainRecord(body)) return jsonResponse({ error: "body must be an object" }, 400);
    if (typeof body.name !== "string" || typeof body.id !== "string" || typeof body.paused !== "boolean") return jsonResponse({ error: "name, id and paused required" }, 400);
    if (!isValidProviderName(body.name) || !hasOwnProvider(config.providers, body.name)) return jsonResponse({ error: "unknown provider" }, 404);
    const { setProviderApiKeyPausedWithResult } = await import("../../providers/api-key-pause");
    const result = setProviderApiKeyPausedWithResult(config, body.name, body.id, body.paused);
    return result.ok ? jsonResponse(result) : keyChangeFailed("key not found", 404);
  }
  if (url.pathname === "/api/providers/keys/active" && req.method === "PUT") {
    const body = await readManagementJsonFields(req) as { name?: string; id?: string };
    const name = (body.name ?? "").trim();
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    if (!body.id) return jsonResponse({ error: "missing id" }, 400);
    const { setActiveProviderApiKey } = await import("../../providers/api-keys");
    if (!setActiveProviderApiKey(config, name, body.id)) return keyChangeFailed("key not found", 404);
    const { clearModelCache } = await import("../../codex/model-cache");
    clearModelCache(name);
    const { clearProviderQuotaCache } = await import("../../providers/quota");
    clearProviderQuotaCache();
    const { clearKeyCooldowns, forgetApiKeyRotationCursor } = await import("../../providers/key-failover");
    clearKeyCooldowns(name); // manual key management resets 429 cooldown state
    // ...and the rotation cursor with it. A cursor that predates the operator's choice would
    // hand the next proactive pick straight back to whichever key the pool had reached.
    forgetApiKeyRotationCursor(name);
    return jsonResponse({ ok: true, name, activeId: body.id });
  }
  if (url.pathname === "/api/providers/keys/alias" && req.method === "PUT") {
    const body = await readManagementJsonFields(req) as { name?: unknown; id?: unknown; alias?: unknown };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const id = typeof body.id === "string" ? body.id.trim() : "";
    const alias = typeof body.alias === "string" ? body.alias.trim() : "";
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    if (!id) return jsonResponse({ error: "missing id" }, 400);
    if (typeof body.alias !== "string" || alias.length > 80 || /[\x00-\x1f\x7f]/.test(alias)) {
      return jsonResponse({ error: "alias must be at most 80 printable characters" }, 400);
    }
    const { setProviderApiKeyLabel } = await import("../../providers/api-keys");
    if (!setProviderApiKeyLabel(config, name, id, alias || undefined)) return jsonResponse({ error: "key not found" }, 404);
    return jsonResponse({ ok: true, name, id, alias: alias || null });
  }
  if (url.pathname === "/api/providers/keys" && req.method === "DELETE") {
    const name = (url.searchParams.get("name") ?? "").trim();
    const id = url.searchParams.get("id") ?? "";
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    if (!id) return jsonResponse({ error: "missing id" }, 400);
    const { removeProviderApiKey } = await import("../../providers/api-keys");
    if (!removeProviderApiKey(config, name, id)) return keyChangeFailed("key not found", 404);
    const { clearModelCache } = await import("../../codex/model-cache");
    clearModelCache(name);
    const { clearProviderQuotaCache } = await import("../../providers/quota");
    clearProviderQuotaCache();
    const { clearKeyCooldowns, forgetApiKeyRotationCursor } = await import("../../providers/key-failover");
    clearKeyCooldowns(name); // manual key management resets 429 cooldown state
    // ...and the rotation cursor with it. A cursor that predates the operator's choice would
    // hand the next proactive pick straight back to whichever key the pool had reached.
    forgetApiKeyRotationCursor(name);
    return jsonResponse({ ok: true });
  }

  // ---------------------------------------------------------------------------
  // API Keys management
  // ---------------------------------------------------------------------------
  if (url.pathname === "/api/keys" && req.method === "GET") {
    if (hasExpiredApiKeyRotation(config)) {
      try {
        commitProviderPatch(config, () => { removeExpiredApiKeyRotations(config); }, saveConfigPreservingClaudeCode);
        reconcileLiveStateStores();
      } catch (error) {
        // The list is readable without this cleanup, and an expired rotation no longer authenticates.
        if (!isConfigWriteRefusal(error)) throw error;
      }
    }
    const keys = config.apiKeys ?? [];
    const endpoints = buildApiAccessEndpoints(config, {
      requestUrl: req.url,
      requestHost: req.headers.get("host"),
      requestOrigin: req.headers.get("origin"),
    });
    const { readApiKeyUsageRollup } = await import("./api-key-usage");
    const { rollup, attributionSince, historyTruncated, usageIncomplete, usageIncompleteReason } = await readApiKeyUsageRollup(keys.map(k => k.id), config.managementUsageMaxReadBytes);
    // 8 random hex past the fixed `ocx_data_` literal: enough to tell two keys
    // apart in a list, with 128 bits of the tail still unrevealed. Masking only
    // 8 characters showed `ocx_data...` for every key ever generated.
    const keyViews = keys.map(k => ({
      id: k.id,
      name: k.name,
      prefix: k.key.slice(0, 17) + "...",
      createdAt: k.createdAt,
      ...apiKeyPolicyView(k),
      ...(k.pendingRotation ? { pendingRotation: {
        id: k.pendingRotation.id,
        createdAt: k.pendingRotation.createdAt,
        expiresAt: k.pendingRotation.expiresAt,
      } } : {}),
      usage: rollup.get(k.id) ?? { requests7d: 0, totalRequests: 0 },
    }));
    // Read after the views: the first key with budgets is what creates the store this reports on.
    const budgetHistory = apiKeyBudgetHistoryState();
    return jsonResponse({
      keys: keyViews,
      // Dataset-level and singular: it describes the usage log, not any one key.
      ...(attributionSince ? { attributionSince } : {}),
      ...(historyTruncated ? { historyTruncated: true } : {}),
      ...(usageIncomplete ? { usageIncomplete: true, usageIncompleteReason } : {}),
      ...(budgetHistory ? { budgetHistory } : {}),
      authMatrix: AUTH_MATRIX,
      ...endpoints,
    }, 200, req, config);
  }

  if (url.pathname === "/api/keys/reveal" && req.method === "POST") {
    if (principal !== "gui-session") {
      return jsonResponse({ error: "dashboard session required" }, 403, req, config);
    }
    // Local page bootstrap is sufficient for the dashboard, not stored-secret disclosure.
    const authorized = () => ctx.sessionControl?.canRevealDataKeys?.(req, config) === true;
    const denied = () => jsonResponse({ error: "operator-authorized dashboard session required" }, 403, req, config);
    if (!authorized()) return denied();
    const body = await readJsonBody(req);
    // Body reception can outlive the session or its revocation; do not trust cached admission.
    if (!authorized()) return denied();
    if (!body || Object.keys(body).length !== 1 || typeof body.id !== "string" || !body.id) {
      return jsonResponse({ error: "invalid body" }, 400, req, config);
    }
    const entry = config.apiKeys?.find(key => key.id === body.id);
    if (!entry) return jsonResponse({ error: "key not found" }, 404, req, config);
    const response = jsonResponse({ key: entry.key }, 200, req, config);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  if (url.pathname === "/api/keys/rotate" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body || Object.keys(body).length !== 1 || typeof body.id !== "string" || !body.id) {
      return jsonResponse({ error: "invalid body" }, 400, req, config);
    }
    const keyId = body.id;
    let result: ReturnType<typeof startApiKeyRotation> | undefined;
    try {
      commitProviderPatch(config, () => {
        result = startApiKeyRotation(config, keyId);
      }, next => {
        if (result && !("error" in result)) saveConfigPreservingClaudeCode(next);
      });
    } catch (error) {
      if (isConfigWriteRefusal(error)) throw error;
      return jsonResponse({ error: "Could not save settings" }, 500, req, config);
    }
    if (!result || "error" in result) {
      return jsonResponse({ error: result?.error === "not-found" ? "key not found" : "rotation already pending" }, result?.error === "not-found" ? 404 : 409, req, config);
    }
    reconcileLiveStateStores();
    return jsonResponse(result, 201, req, config);
  }

  if (url.pathname === "/api/keys/rotate/commit" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body || Object.keys(body).length !== 2 || typeof body.id !== "string" || !body.id
      || typeof body.rotationId !== "string" || !body.rotationId) {
      return jsonResponse({ error: "invalid body" }, 400, req, config);
    }
    const keyId = body.id;
    const rotationId = body.rotationId;
    let result: ReturnType<typeof commitApiKeyRotation> | undefined;
    try {
      commitProviderPatch(config, () => {
        result = commitApiKeyRotation(config, keyId, rotationId);
      }, next => {
        if (result && (!("error" in result) || result.error === "expired")) {
          saveConfigPreservingClaudeCode(next);
        }
      });
    } catch (error) {
      if (isConfigWriteRefusal(error)) throw error;
      return jsonResponse({ error: "Could not save settings" }, 500, req, config);
    }
    if (!result || "error" in result) {
      return jsonResponse({ error: result?.error === "not-found" ? "key rotation not found" : `rotation ${result?.error}` }, result?.error === "not-found" ? 404 : 409, req, config);
    }
    reconcileLiveStateStores();
    return jsonResponse({ ok: true }, 200, req, config);
  }

  if (url.pathname === "/api/keys/rotate" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    if (!body || Object.keys(body).length !== 2 || typeof body.id !== "string" || !body.id
      || typeof body.rotationId !== "string" || !body.rotationId) {
      return jsonResponse({ error: "invalid body" }, 400, req, config);
    }
    const keyId = body.id;
    const rotationId = body.rotationId;
    let aborted = false;
    try {
      commitProviderPatch(config, () => {
        aborted = abortApiKeyRotation(config, keyId, rotationId);
      }, next => {
        if (aborted) saveConfigPreservingClaudeCode(next);
      });
    } catch (error) {
      if (isConfigWriteRefusal(error)) throw error;
      return jsonResponse({ error: "Could not save settings" }, 500, req, config);
    }
    if (!aborted) {
      return jsonResponse({ error: "key rotation not found or mismatched" }, 409, req, config);
    }
    reconcileLiveStateStores();
    return jsonResponse({ ok: true }, 200, req, config);
  }

  if (url.pathname === "/api/keys" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body) return jsonResponse({ error: "invalid body" }, 400, req, config);
    const nameField = validateKeyName(body.name, { required: false });
    if ("error" in nameField) return jsonResponse({ error: nameField.error }, 400, req, config);
    const name = nameField.value || "default";
    const policy: Partial<ApiKeyPolicy> = {};
    const applied = applyApiKeyPolicyInput(policy as OcxApiKeyEntry, body);
    if ("error" in applied) return jsonResponse({ error: applied.error }, 400, req, config);
    const entry = issueApiKeyInProcess(config, name, undefined, policy); // shared helper uses randomBytes(20)
    const stored = config.apiKeys?.find(key => key.id === entry.id);
    return jsonResponse({
      id: entry.id, name: entry.name, key: entry.key, createdAt: entry.createdAt,
      ...(stored ? apiKeyPolicyView(stored) : {}),
    }, 201, req, config);
  }

  if (url.pathname === "/api/keys" && req.method === "PATCH") {
    const body = await readJsonBody(req);
    if (!body) return jsonResponse({ error: "invalid body" }, 400, req, config);
    if (typeof body.id !== "string" || !body.id) return jsonResponse({ error: "id required" }, 400, req, config);
    const existing = (config.apiKeys ?? []).find(k => k.id === body.id);
    if (!existing) return jsonResponse({ error: "key not found" }, 404, req, config);
    const entry = { ...existing };
    // Rename and policy are independent edits. A scope-only PATCH must not have
    // to restate the name, and a rename must not silently widen a scope, so
    // each field is applied only when the caller actually sent it.
    const renaming = body.name !== undefined;
    if (renaming) {
      const nameField = validateKeyName(body.name, { required: true });
      if ("error" in nameField) return jsonResponse({ error: nameField.error }, 400, req, config);
      entry.name = nameField.value;
    }
    const applied = applyApiKeyPolicyInput(entry, body);
    if ("error" in applied) return jsonResponse({ error: applied.error }, 400, req, config);
    // Accepting the consumption a restart could not recover changes no config: it lifts the
    // `unrecovered` state of this key's budgets, after the edits beside it are saved.
    const acceptingMissing = body.acceptMissingBudgetUsage !== undefined;
    if (acceptingMissing && body.acceptMissingBudgetUsage !== true) {
      return jsonResponse({ error: "acceptMissingBudgetUsage must be true" }, 400, req, config);
    }
    if (!renaming && applied.applied.length === 0 && !acceptingMissing) {
      return jsonResponse({ error: "name or a policy field required" }, 400, req, config);
    }
    // Publish the validated replacement only after every field is accepted. A save refused before
    // publication rolls it back, as key rotation does, so an enabled key or a lifted budget never
    // stays live while disk still records the old policy.
    if (renaming || applied.applied.length > 0) {
      try {
        commitProviderPatch(config, () => {
          config.apiKeys = config.apiKeys!.map(key => key === existing ? entry : key);
        }, next => saveConfigPreservingClaudeCode(next));
      } catch (error) {
        if (isConfigWriteRefusal(error)) throw error;
        return jsonResponse({ error: "Could not save settings" }, 500, req, config);
      }
      reconcileLiveStateStores();
    }
    if (acceptingMissing) {
      try {
        acceptMissingApiKeyBudgetUsage(entry.id);
      } catch {
        return jsonResponse({ error: "Could not save budget state" }, 500, req, config);
      }
    }
    // Never echo key material from a rename.
    return jsonResponse({
      id: entry.id,
      name: entry.name,
      createdAt: entry.createdAt,
      // Reading the budgets here also creates their storage the moment the first one is set, so
      // its history import starts from this instant rather than from the next request.
      ...apiKeyPolicyView(entry),
    }, 200, req, config);
  }

  if (url.pathname === "/api/keys" && req.method === "DELETE") {
    const body = await readJsonBody(req);
    if (!body) return jsonResponse({ error: "invalid body" }, 400, req, config);
    if (typeof body.id !== "string" || !body.id) return jsonResponse({ error: "id required" }, 400, req, config);
    // A stale id must not read as a successful revocation.
    if (!revokeApiKeyInProcess(config, body.id)) return jsonResponse({ error: "key not found" }, 404, req, config);
    return jsonResponse({ success: true }, 200, req, config);
  }

  return null;
}
