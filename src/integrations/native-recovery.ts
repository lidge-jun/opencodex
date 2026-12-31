/**
 * Why Codex or Claude Code is recovering.
 *
 * The code and its details are for a caller that has its own words, such as the dashboard in twelve languages. The
 * English text is for the terminal and for callers that only show it. The dashboard bundles and type-checks this file,
 * so it imports nothing.
 *
 * Contract: structure/clients/integration-recovery.md.
 */
export interface NativeRecovery {
  code: NativeRecoveryCode;
  /** When it was interrupted, as an ISO timestamp. */
  at?: string;
  /** The record that cannot be read. */
  path?: string;
}

const REASONS = {
  "codex-connect": ({ at }: Details) => `Connecting Codex was interrupted at ${at}. Running ocx sync or ocx restore finishes it.`,
  "codex-connect-unclear": ({ at }: Details) => `Connecting Codex was interrupted at ${at}, and config.toml changed since, so OpenCodex cannot tell which values it wrote. Nothing is changed automatically. Run ocx restore --set-aside-interrupted to keep your files as they are and start over.`,
  "codex-change-unreadable": ({ path }: Details) => `The record of an interrupted Codex change cannot be read (${path}). Run ocx restore --set-aside-interrupted.`,
  "codex-set-aside": () => "Setting interrupted Codex evidence aside was not finished. The next OpenCodex write to Codex finishes it.",
  "codex-restore-unwritten": ({ at }: Details) => `Restoring Codex to its native configuration was interrupted at ${at}, before config.toml was written. Run ocx restore to finish it, or connect Codex again.`,
  "codex-restore-unclear": ({ at }: Details) => `Restoring Codex to its native configuration was interrupted at ${at}, after config.toml may have been written. Nothing is changed automatically. Run ocx restore to finish it, or connect Codex again.`,
  "codex-restore-leftovers": ({ at }: Details) => `Codex runs natively again, but restoring its model catalog or history was not finished at ${at}. Run ocx restore to finish it, or connect Codex again.`,
  "codex-restore-unreadable": ({ path }: Details) => `The record of an unfinished Codex restore cannot be read (${path}). Run ocx restore --set-aside-interrupted.`,
  "claude-settings": () => "Writing the Claude Code settings was interrupted. Switch Claude Code here, or apply or remove first-party mode, to finish it.",
};
type Details = Omit<NativeRecovery, "code">;
export type NativeRecoveryCode = keyof typeof REASONS;
export const NATIVE_RECOVERY_CODES = Object.keys(REASONS) as readonly NativeRecoveryCode[];

/** The same in English. */
export function nativeRecoveryReason(recovery: NativeRecovery): string {
  return REASONS[recovery.code](recovery);
}

/** Both forms, for a status that carries them side by side. */
export function explainedRecovery(recovery: NativeRecovery): { reason: string; recovery: NativeRecovery } {
  return { reason: nativeRecoveryReason(recovery), recovery };
}
