import { REPROBE_DEFAULT_MS, tierValues } from "../combo-policies";
import type { ComboItem, ComboTarget } from "../combo-workspace-data";

function comparable(value: unknown, key: string): string | undefined {
  if (key === "decisionProvider" || key === "decisionModel" || key === "decisionTimeoutMs" || key === "costTier") return JSON.stringify(value ?? null);
  if (key === "decisionQuotaTiers") return JSON.stringify(tierValues(value as ComboItem["decisionQuotaTiers"]));
  if (key === "cooldownReprobe") {
    const probe = value as ComboItem["cooldownReprobe"];
    return probe?.enabled ? String(probe.intervalMs ?? REPROBE_DEFAULT_MS) : undefined;
  }
  if (key === "contextWindowPolicy") return String(value ?? "min");
  if (key === "capabilityPolicy") return String(value ?? "intersection");
  if (key === "jevEffortMode") return String(value ?? "decide");
  if (["decisionQuotaSignals", "jevSubscriptionFallback", "allowMeteredTargets", "quotaOnlyFallback", "preserveFallbackModel", "metered", "lastResort"].includes(key)) return JSON.stringify(Boolean(value));
  if (key === "speedTiers" && Array.isArray(value)) return JSON.stringify(value.toSorted());
  return JSON.stringify(value);
}

const identity = (target: ComboTarget) => !target.provider.trim() || !target.model.trim()
  ? JSON.stringify(["draft", target.clientKey, null])
  : JSON.stringify([target.provider.trim(), target.model.trim()]);
const targetValue = (target: ComboTarget) => {
  const { clientKey: _clientKey, speedTiers, metered, lastResort, costTier, ...rest } = target;
  return JSON.stringify({ ...rest, metered: Boolean(metered), lastResort: Boolean(lastResort), costTier: costTier ?? null, speedTiers: speedTiers?.toSorted() });
};

function mergeTargets(previous: ComboTarget[], draft: ComboTarget[], remote: ComboTarget[]) {
  const old = new Map(previous.map(target => [identity(target), target]));
  const local = new Map(draft.map(target => [identity(target), target]));
  const incoming = new Map(remote.map(target => [identity(target), target]));
  const merged = new Map<string, ComboTarget>();
  let conflict = false;
  for (const key of new Set([...old.keys(), ...local.keys(), ...incoming.keys()])) {
    const before = old.get(key), mine = local.get(key), theirs = incoming.get(key);
    if (!before) {
      if (mine && theirs && targetValue(mine) !== targetValue(theirs)) {
        conflict = true;
        merged.set(key, { ...mine, metered: Boolean(mine.metered || theirs.metered) });
      } else if (mine || theirs) merged.set(key, (mine || theirs)!);
      continue;
    }
    if (!mine || !theirs) {
      const survivor = mine || theirs;
      if (survivor && targetValue(survivor) !== targetValue(before)) {
        conflict = true;
        // A remotely removed target with local edits needs an explicit decision.
        if (mine) merged.set(key, mine);
      }
      continue;
    }
    const target = { ...theirs, clientKey: mine.clientKey ?? theirs.clientKey };
    for (const field of ["weight", "reasoningEfforts", "speedTiers", "modelProfile", "metered", "lastResort", "costTier"] as const) {
      const prior = comparable(before[field], field);
      const myValue = comparable(mine[field], field);
      const theirValue = comparable(theirs[field], field);
      if (myValue !== prior) {
        Object.assign(target, { [field]: mine[field] });
        if (theirValue !== prior && theirValue !== myValue) {
          conflict = true;
          if (field === "metered") target.metered = Boolean(mine.metered || theirs.metered);
        }
      }
    }
    merged.set(key, target);
  }
  const oldOrder = previous.map(identity).filter(key => local.has(key));
  const localOrder = draft.map(identity).filter(key => old.has(key));
  const reordered = JSON.stringify(oldOrder) !== JSON.stringify(localOrder);
  const common = new Set([...old.keys()].filter(key => local.has(key) && incoming.has(key)));
  const baselineOrder = previous.map(identity).filter(key => common.has(key));
  const myOrder = draft.map(identity).filter(key => common.has(key));
  const theirOrder = remote.map(identity).filter(key => common.has(key));
  const sameOrder = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
  const remoteReordered = !sameOrder(baselineOrder, theirOrder);
  const orderConflict = !sameOrder(baselineOrder, myOrder) && remoteReordered && !sameOrder(myOrder, theirOrder);
  const hasIncomplete = draft.some(target => !target.provider.trim() || !target.model.trim());
  const order = reordered || (hasIncomplete && !remoteReordered) ? [...draft, ...remote] : [...remote, ...draft];
  const targets: ComboTarget[] = [];
  for (const item of order) {
    const key = identity(item);
    const target = merged.get(key);
    if (target) { targets.push(target); merged.delete(key); }
  }
  return { targets, conflict, orderConflict };
}

/**
 * Resolve only a target-order conflict in favor of the saved order: targets that also exist on
 * the server take its order, while draft-only targets keep their slots and every target keeps
 * its merged fields.
 */
export function applySavedTargetOrder(current: ComboTarget[], saved: ComboTarget[]): ComboTarget[] {
  const rank = new Map<string, number>();
  for (const key of saved.map(identity)) if (!rank.has(key)) rank.set(key, rank.size);
  // Every row the server also has keeps a slot; duplicates of one identity stay together (stable sort).
  const slots = current.flatMap((target, index) => rank.has(identity(target)) ? [index] : []);
  const ordered = slots.map(index => current[index]!)
    .sort((left, right) => rank.get(identity(left))! - rank.get(identity(right))!);
  const result = [...current];
  slots.forEach((slot, position) => { result[slot] = ordered[position]!; });
  return result;
}

const recipientFields = ["decisionProvider", "decisionModel"] as const;
const jevFields = [
  ...recipientFields, "decisionTimeoutMs", "sessionPin",
  "decisionQuotaSignals", "decisionQuotaTiers", "jevSubscriptionFallback", "jevEffortMode",
  "jevQuotaPacing", "decisionTrustModelProfiles",
] as const;

// Keep dependent fields together so both conflict actions restore a coherent choice.
function jevConflicts(previous: ComboItem, draft: ComboItem, remote: ComboItem): Set<keyof ComboItem> {
  const conflicts = new Set<keyof ComboItem>();
  const differs = (a: ComboItem, b: ComboItem, key: keyof ComboItem) =>
    comparable(a[key], key) !== comparable(b[key], key);
  const localJev = draft.strategy === "jev";
  const remoteJev = remote.strategy === "jev";
  if (previous.strategy === "jev" && localJev !== remoteJev) {
    // Leaving JEV drops its settings. Require a choice if the other side edited them.
    const active = localJev ? draft : remote;
    if (!jevFields.some(key => differs(previous, active, key))) return conflicts;
    conflicts.add("strategy");
    for (const key of jevFields) {
      if (differs(previous, active, key) || differs(draft, remote, key)) conflicts.add(key);
    }
  } else if (localJev && remoteJev) {
    // Provider and model are mutually exclusive selectors for one recipient.
    const different = recipientFields.filter(key => differs(draft, remote, key));
    if (!different.length) return conflicts;
    const localChanged = recipientFields.some(key => differs(previous, draft, key));
    const remoteChanged = recipientFields.some(key => differs(previous, remote, key));
    // A new opt-in on either side belongs to the recipient chosen on that side.
    const consentConflict = !previous.decisionQuotaSignals
      && ((draft.decisionQuotaSignals && remoteChanged) || (remote.decisionQuotaSignals && localChanged));
    if (consentConflict || (localChanged && remoteChanged)) {
      if (consentConflict) conflicts.add("decisionQuotaSignals");
      for (const key of different) conflicts.add(key);
    }
  }
  return conflicts;
}

export function mergeComboDraft(previous: ComboItem, draft: ComboItem, remote: ComboItem) {
  const merged = { ...remote };
  const keepLocal = jevConflicts(previous, draft, remote);
  const conflicts: string[] = [...keepLocal];
  const targets = mergeTargets(previous.targets, draft.targets, remote.targets);
  merged.targets = targets.targets;
  if (targets.conflict) conflicts.push("targets");
  if (targets.orderConflict) conflicts.push("targets order");
  for (const key of Object.keys({ ...previous, ...draft, ...remote }) as (keyof ComboItem)[]) {
    if (key === "targets") continue;
    const oldValue = comparable(previous[key], key);
    const localValue = comparable(draft[key], key);
    const remoteValue = comparable(remote[key], key);
    if (keepLocal.has(key) || localValue !== oldValue) {
      Object.assign(merged, { [key]: draft[key] });
      if (!keepLocal.has(key) && remoteValue !== oldValue && remoteValue !== localValue) {
        conflicts.push(key);
        if (key === "allowMeteredTargets") merged.allowMeteredTargets = Boolean(draft.allowMeteredTargets && remote.allowMeteredTargets);
      }
    }
  }
  return { merged, conflicts };
}
