import type { CodexAuthAccountsSnapshot, MainAccountInfoSnapshot } from "../../codex/auth-api";
import type { OcxConfig } from "../../types";

export type CodexAuthAccountsSnapshotPromise = Promise<CodexAuthAccountsSnapshot>;

interface CodexQuotaReader {
  effectiveCodexAuthAccountId(config: OcxConfig): string;
  listCodexAuthAccountsSnapshot(config: OcxConfig, forceRefresh: boolean): CodexAuthAccountsSnapshotPromise;
  fetchMainAccountInfoSnapshot(forceRefresh: boolean, config: OcxConfig): Promise<MainAccountInfoSnapshot>;
}

let reader: CodexQuotaReader | undefined;

export function registerCodexQuotaReader(source: CodexQuotaReader): void {
  reader = source;
}

export function codexQuotaReader(): CodexQuotaReader {
  if (!reader) throw new Error("Codex quota reader is not registered");
  return reader;
}
