import { createHash } from "node:crypto";
import type { OcxConfig } from "../types";
import { antigravityEffortFamilyIds, type AntigravityEffortFamilyRow } from "./antigravity-effort-families";
import { routedSlug } from "./slug-codec";

/** Policy writes replace the array. Retirement and admission can leave its length unchanged. */
export function capturePolicySelections(target: OcxConfig, run: () => boolean) {
  const before = new Map(Object.entries(target.providers).map(([name, provider]) => [name, provider.selectedModels]));
  const changed = run();
  const selectedModels = Object.fromEntries(Object.entries(target.providers)
    .filter(([name, provider]) => provider.selectedModels !== before.get(name))
    .map(([name, provider]) => [name, provider.selectedModels]));
  return { changed, selectedModels };
}

type PolicyList = "disabled" | "selected";
type KnownModelBaseline = NonNullable<NonNullable<OcxConfig["modelDiscovery"]>["knownModels"]>[string];

function digest(provider: string, list: PolicyList, count: number, values: readonly string[], tiers: number[] = []): string {
  const input = tiers.length ? [provider, list, count, values, tiers] : [provider, list, count, values];
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/**
 * Only the provider-local suffix appended by this policy is eligible for retirement.
 * A missing receipt, a legacy file, or an edited list makes every existing entry
 * an operator choice. Never infer ownership from a name or an arrival timestamp.
 */
export function extendPolicyChoices(
  provider: string,
  list: PolicyList,
  current: readonly string[],
  arrivals: readonly string[],
  baseline: KnownModelBaseline,
  rows: readonly AntigravityEffortFamilyRow[],
): string[] | undefined {
  const receipt = baseline.automaticChoices?.[list];
  if (!arrivals.length && !receipt) return;
  const disabled = list === "disabled";
  const belongs = (value: string) => !disabled || value.startsWith(provider + "/");
  const scoped = disabled ? current.filter(belongs) : current;
  const seen = new Set(scoped);
  const additions: string[] = [];
  for (const value of arrivals) {
    if (seen.has(value)) continue;
    seen.add(value);
    additions.push(value);
  }
  const count = receipt?.count ?? 0;
  const priorTiers = receipt?.familyTiers ?? [];
  const verified = Array.isArray(priorTiers) && priorTiers.length <= count
    && Number.isSafeInteger(count) && count > 0 && count <= scoped.length
    && (disabled || count < scoped.length)
    && receipt?.digest === digest(provider, list, count, scoped, priorTiers);
  const obsolete = new Set<string>();
  const familyTiers: number[] = [];
  if (verified) {
    // A tier can be absent during removal grace or while its family is in
    // history. Only a complete roster can establish the relationship.
    const key = (id: string) => disabled ? routedSlug(provider, id) : id;
    const confirmed = new Set(rows.flatMap(row => antigravityEffortFamilyIds(row) ?? []).map(key));
    const prior = new Set(priorTiers);
    const retained = new Set([...baseline.ids, ...baseline.removed].map(key));
    for (const [i, value] of scoped.slice(-count).entries()) {
      const family = (confirmed.has(value) || prior.has(i))
        && retained.has(value.slice(0, value.lastIndexOf("-")));
      if (family) familyTiers.push(i - obsolete.size);
      else if (!retained.has(value)) obsolete.add(value);
    }
  }
  if (!additions.length && !obsolete.size
    && (!verified || JSON.stringify(priorTiers) === JSON.stringify(familyTiers))) return;
  const next = current.filter(value => !obsolete.has(value)).concat(additions);
  const managed = (verified ? count : 0) - obsolete.size + additions.length;
  if (!managed) {
    delete baseline.automaticChoices?.[list];
    if (!Object.keys(baseline.automaticChoices ?? {}).length) delete baseline.automaticChoices;
    return next;
  }
  baseline.automaticChoices = {
    ...baseline.automaticChoices,
    [list]: {
      count: managed,
      digest: digest(provider, list, managed, disabled ? next.filter(belongs) : next, familyTiers),
      ...(familyTiers.length ? { familyTiers } : {}),
    },
  };
  return next;
}
