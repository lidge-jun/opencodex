import { codexAccountLogLabel } from "../account-label";
import { isCodexAccountPaused } from "../account-pause";
import { isSelectableCodexPoolAccount } from "../account-id";
import {
  codexAccountRecordFromSnapshot,
  peekCodexAccountRecordStore,
  poolQuotaHistoryIdentityOf,
} from "../account-store";
import { isAccountNeedsReauthForRecord } from "../account-runtime-state";
import { diagnosePoolWindows } from "../pool-window-diagnostic";
import { peekAccountQuotaHistory } from "../quota";
import { isCodexAccountPlanExcluded } from "../routing";
import type { CodexAccountCredentialRecord, OcxConfig } from "../../types";
import { jsonResponse } from "./http";
import { getRuntimeConfig } from "./runtime-config";

function liveGeneration(record: CodexAccountCredentialRecord | null | undefined): number | undefined {
  return record?.credential && record.deletedAt == null ? record.generation : undefined;
}

/** Read-only CLI projection of cached pool-window observations. Executes no refresh or warmup. */
export async function handleCodexPoolWindowDiagnosticRoute(
  req: Request,
  url: URL,
  config: OcxConfig,
): Promise<Response> {
  if (req.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405);
  if ([...url.searchParams.keys()].length > 0) {
    return jsonResponse({ error: "Pool window diagnostic takes no query parameters" }, 400);
  }
  const runtimeConfig = getRuntimeConfig(config);
  const configured = (runtimeConfig.codexAccounts ?? []).filter(isSelectableCodexPoolAccount);
  // Observe-only read: no permission hardening, invalid-config backup or decision-roster publication.
  const snapshot = configured.length === 0 ? {} : peekCodexAccountRecordStore();
  const captured = configured.map(account => {
    const record = codexAccountRecordFromSnapshot(snapshot, account.id);
    const credentialGeneration = liveGeneration(record);
    const historyIdentity = poolQuotaHistoryIdentityOf(record);
    return {
      accountId: account.id,
      logLabel: codexAccountLogLabel(account),
      paused: isCodexAccountPaused(runtimeConfig, account.id),
      planExcluded: isCodexAccountPlanExcluded(runtimeConfig, account.id),
      needsReauth: isAccountNeedsReauthForRecord(account.id, record),
      credentialGeneration,
      historyIdentity,
      samples: credentialGeneration === undefined ? [] : peekAccountQuotaHistory(account.id, record),
    };
  });
  const diagnostic = diagnosePoolWindows({
    now: Date.now(),
    accounts: captured.map(account => ({
      accountId: account.accountId,
      logLabel: account.logLabel,
      paused: account.paused,
      planExcluded: account.planExcluded,
      needsReauth: account.needsReauth,
      ...(account.credentialGeneration !== undefined ? { credentialGeneration: account.credentialGeneration } : {}),
      samples: account.samples,
    })),
  });
  // Publish only the projection whose account membership and credential identities still match one
  // fresh store snapshot; a generation change between capture and projection fails closed.
  const afterSnapshot = captured.length === 0 ? {} : peekCodexAccountRecordStore();
  const afterAccounts = (getRuntimeConfig(config).codexAccounts ?? []).filter(isSelectableCodexPoolAccount);
  const afterIds = new Set(afterAccounts.map(account => account.id));
  const intact = afterIds.size === captured.length && captured.every(account => {
    if (!afterIds.has(account.accountId)) return false;
    const record = codexAccountRecordFromSnapshot(afterSnapshot, account.accountId);
    return liveGeneration(record) === account.credentialGeneration
      && poolQuotaHistoryIdentityOf(record) === account.historyIdentity;
  });
  if (!intact) return jsonResponse({ error: "Pool account identities changed during diagnostic; retry" }, 409);
  return jsonResponse(diagnostic);
}
