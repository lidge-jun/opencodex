import { createHash } from "node:crypto";
import type { OcxConfig } from "../types";
import { routedSlug } from "./slug-codec";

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
): string[] | undefined {
  if (!arrivals.length) return;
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
  if (!additions.length) return;

  const receipt = baseline.automaticChoices?.[list];
  const count = receipt?.count ?? 0;
  const verified = Number.isSafeInteger(count) && count > 0 && count <= scoped.length
    && (disabled || count < scoped.length)
    && receipt?.digest === digest(provider, list, count, scoped);
  const obsolete = new Set<string>();
  if (verified) {
    const retained = new Set([...baseline.ids, ...baseline.removed]
      .map(id => disabled ? routedSlug(provider, id) : id));
    for (const value of scoped.slice(-count)) {
      if (!retained.has(value)) obsolete.add(value);
    }
  }
  const next = current.filter(value => !obsolete.has(value)).concat(additions);
  const managed = (verified ? count : 0) - obsolete.size + additions.length;
  baseline.automaticChoices = {
    ...baseline.automaticChoices,
    [list]: { count: managed, digest: digest(provider, list, managed, disabled ? next.filter(belongs) : next) },
  };
  return next;
}
