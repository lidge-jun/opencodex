import type { TKey } from "./i18n/translation-context";

/** Only project known refusal reasons. Never display the server's free-form error. */
export function resumeFailure(status: number, result: { code?: unknown; reason?: unknown } | null): TKey {
  if (status !== 409) return "accountsV2.unconfirmed";
  if (result?.code !== "resume_refused") return "accountsV2.conflict";
  switch (result.reason) {
    case "pause_not_remote_clearable": return "accountsV2.permanent";
    case "health_check_unsupported": return "accountsV2.unsupported";
    case "needs_reauth":
    case "credential_expired": return "accountsV2.signIn";
    case "usage_read_failed": return "accountsV2.readFailed";
    case "account_changed": return "accountsV2.changed";
    default: return "accountsV2.unconfirmed";
  }
}

export function confirmedResume(value: unknown, id: string, provider?: string): boolean {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return row.ok === true && row.paused === false && (row.unchanged === undefined || row.unchanged === true)
    && (provider === undefined ? row.id === id : row.provider === provider && row.accountId === id);
}
