import { isConcreteCodexDaybreakModelId } from "../providers/model-discovery-limits";
import type { CodexAvailableAccessPrograms, CodexModelEntitlementSnapshot } from "./model-entitlements";

export const DAYBREAK_BLUE_ALIAS = "gpt-daybreak-blue-latest";
const versionOrder = new Intl.Collator("en", { numeric: true });
const familyOrder = ["sol", "astra", "terra", "luna"];

function familyRank(family: string | undefined): number {
  const index = familyOrder.indexOf(family ?? "");
  return index === -1 ? familyOrder.length : index;
}

/** Prefer the newest numeric GPT version. Resolve ties consistently across accounts and the picker. */
export function sortCodexDaybreakModels(models: Iterable<string>): string[] {
  return [...new Set(models)].sort((left, right) => {
    const [, leftVersion, leftFamily] = left.split("-");
    const [, rightVersion, rightFamily] = right.split("-");
    return versionOrder.compare(rightVersion!, leftVersion!) || familyRank(leftFamily) - familyRank(rightFamily)
      || versionOrder.compare(left, right);
  });
}

export function rosterDaybreakModels(roster: {
  confirmed: boolean;
  models: ReadonlySet<string>;
  accessProgramsByModel?: ReadonlyMap<string, CodexAvailableAccessPrograms>;
}): string[] {
  if (!roster.confirmed || !roster.models.has(DAYBREAK_BLUE_ALIAS)) return [];
  return [...roster.models].filter(model => isConcreteCodexDaybreakModelId(model)
    && roster.accessProgramsByModel?.get(model)?.cyber?.includes("daybreak_blue"));
}

export class CodexDaybreakSelectionError extends Error {}

/** Limit ordinary Pool selection before affinity, quotas and preference order select the serving account. */
export function daybreakEligibleAccounts(snapshot: CodexModelEntitlementSnapshot, preferred?: string): ReadonlySet<string> {
  const accounts = new Set<string>();
  for (const [accountId, models] of snapshot.modelsByAccount) {
    const choices = rosterDaybreakModels({
      confirmed: snapshot.confirmedAccountIds.has(accountId), models,
      accessProgramsByModel: snapshot.accessProgramsByAccount?.get(accountId),
    });
    if (preferred === undefined ? choices.length > 0 : choices.includes(preferred)) accounts.add(accountId);
  }
  return accounts;
}

export function selectCodexDaybreakModel(models: readonly string[], requested?: string): string {
  const model = requested === undefined ? sortCodexDaybreakModels(models)[0]
    : models.includes(requested) ? requested : undefined;
  if (!model) throw new CodexDaybreakSelectionError(requested
    ? "The selected Codex account has no confirmed Daybreak Blue access for the requested model."
    : "The selected Codex account has no confirmed model offering Daybreak Blue.");
  return model;
}

export function daybreakBluePrograms(value: unknown): Record<string, unknown> {
  if (value === undefined) return { cyber: "daybreak_blue" };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CodexDaybreakSelectionError("Daybreak Blue requires an access_programs object.");
  }
  const programs = value as Record<string, unknown>;
  if (Object.hasOwn(programs, "cyber") && programs.cyber !== "daybreak_blue") {
    throw new CodexDaybreakSelectionError("The requested cyber access program conflicts with the Daybreak Blue selection.");
  }
  return { ...programs, cyber: "daybreak_blue" };
}
