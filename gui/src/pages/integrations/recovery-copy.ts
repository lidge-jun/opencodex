import type { NativeRecovery, NativeRecoveryCode } from "../../../../src/integrations/native-recovery";
import type { Locale, TFn, TKey } from "../../i18n/translation-context";
import { formatMediumDateTime } from "../../intl-formatters";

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

export function recoveryText(
  { recovery, recoveryReason }: { recovery?: NativeRecovery; recoveryReason?: string }, t: TFn, locale: Locale,
): string | null {
  if (!recovery || !Object.hasOwn(KEYS, recovery.code)) return recoveryReason ?? null;
  return t(KEYS[recovery.code], { time: formatMediumDateTime(recovery.at, locale) ?? recovery.at ?? "", path: recovery.path ?? "" });
}
