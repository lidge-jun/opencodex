import type { CodexModelEntitlementSnapshot } from "../../src/codex/model-entitlements";

export const daybreakAlias = "gpt-daybreak-blue-latest";
export const daybreakBlueRow = {
  slug: "gpt-6-sol",
  available_access_programs: { cyber: ["standard", "daybreak_blue"] },
};

/** Admission and actual per-credential roster reads must each prove both the alias and program. */
export function daybreakEntitlements(accountIds: string[]): CodexModelEntitlementSnapshot {
  return {
    modelsByAccount: new Map(accountIds.map(id => [id, new Set([daybreakAlias, daybreakBlueRow.slug])])),
    confirmedAccountIds: new Set(accountIds),
    clientVersionByAccount: new Map(),
    accessProgramsByAccount: new Map(accountIds.map(id => [id, new Map([
      [daybreakBlueRow.slug, daybreakBlueRow.available_access_programs],
    ])])),
    credentialIdentities: new Map(),
  };
}
