import type { NativeRecovery, NativeRecoveryCode } from "../../../../src/integrations/native-recovery";
import type { Locale, TFn, TKey } from "../../i18n/shared";

const KEYS = {
  "codex-connect": "integrations.recovery.codexConnect",
  "codex-connect-unclear": "integrations.recovery.codexConnectUnclear",
  "codex-change-unreadable": "integrations.recovery.codexChangeUnreadable",
  "codex-set-aside": "integrations.recovery.codexSetAside",
  "codex-restore-unwritten": "integrations.recovery.codexRestoreUnwritten",
  "codex-restore-unclear": "integrations.recovery.codexRestoreUnclear",
  "codex-restore-leftovers": "integrations.recovery.codexRestoreLeftovers",
  "codex-restore-unreadable": "integrations.recovery.codexRestoreUnreadable",
  "claude-settings": "integrations.recovery.claudeSettings",
} as const satisfies Record<NativeRecoveryCode, TKey>;

function timeOf(at: string | undefined, locale: Locale): string {
  const date = new Date(at ?? "");
  return Number.isNaN(date.getTime()) ? at ?? "" : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

/** Why a client is recovering, in the language of the dashboard. A newer server can send a code this page does not know yet. */
export function recoveryText(
  { recovery, recoveryReason }: { recovery?: NativeRecovery; recoveryReason?: string }, t: TFn, locale: Locale,
): string | null {
  if (!recovery || !Object.hasOwn(KEYS, recovery.code)) return recoveryReason ?? null;
  return t(KEYS[recovery.code], { time: timeOf(recovery.at, locale), path: recovery.path ?? "" });
}
