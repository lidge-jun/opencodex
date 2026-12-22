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

function digest(provider: string, list: PolicyList, count: number, values: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([provider, list, count, values])).digest("hex");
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
  const verified = Number.isSafeInteger(count) && count > 0 && count <= scoped.length
    && (disabled || count < scoped.length)
    && receipt?.digest === digest(provider, list, count, scoped);
  const obsolete = new Set<string>();
  if (verified) {
    // The catalog normalizes complete effort families to a public base id.
    // Keep the original wire tier while it belongs to a listed family.
    const tiers = rows.flatMap(row => antigravityEffortFamilyIds(row) ?? []);
    const retained = new Set([...baseline.ids, ...baseline.removed, ...tiers]
      .map(id => disabled ? routedSlug(provider, id) : id));
    for (const value of scoped.slice(-count)) {
      if (!retained.has(value)) obsolete.add(value);
    }
  }
  if (!additions.length && !obsolete.size) return;
  const next = current.filter(value => !obsolete.has(value)).concat(additions);
  const managed = (verified ? count : 0) - obsolete.size + additions.length;
  if (!managed) {
    delete baseline.automaticChoices?.[list];
    if (!Object.keys(baseline.automaticChoices ?? {}).length) delete baseline.automaticChoices;
    return next;
  }
  baseline.automaticChoices = {
    ...baseline.automaticChoices,
    [list]: { count: managed, digest: digest(provider, list, managed, disabled ? next.filter(belongs) : next) },
  };
  return next;
}
