import type { OcxConfig } from "../../types";
import type { NormalizedComboTarget } from "../../combos/types";
import { targetKey } from "../../combos";
import { resolvedComboDestination, routeComboTargetModel, type RouteResult } from "../../router";
import { comboCodexAccountBindingForTarget, type ComboCodexAccountBinding } from "../../combos/target-provider";
import { hasCodexAccountNamespace } from "../../codex/account-namespace-match";
import { comboUnavailableResponse } from "./core-errors";

/** Freeze each target's request-start Codex account namespace binding. */
export function captureComboTargetBindings(
  namespaces: OcxConfig["codexAccountNamespaces"],
  targets: readonly Pick<NormalizedComboTarget, "provider" | "model">[],
): ReadonlyMap<string, ComboCodexAccountBinding> {
  const bindings = new Map<string, ComboCodexAccountBinding>();
  for (const target of targets) {
    const binding = comboCodexAccountBindingForTarget(namespaces, target.provider);
    if (binding) bindings.set(targetKey(target), binding);
  }
  return bindings;
}

type BindableComboPick = {
  target: Pick<NormalizedComboTarget, "provider" | "model">;
  codexAccountBinding?: ComboCodexAccountBinding;
};

/** Attach the admitted binding to a pick; strings from quota-only pins pass through unchanged. */
export function withComboTargetBinding<
  T extends BindableComboPick | "quota-exhausted" | null | undefined
>(bindings: ReadonlyMap<string, ComboCodexAccountBinding>, pick: T): T {
  if (pick === null || pick === undefined || typeof pick === "string") return pick;
  const bindable = pick as BindableComboPick;
  const binding = bindable.codexAccountBinding ?? bindings.get(targetKey(bindable.target));
  if (binding) bindable.codexAccountBinding = binding;
  return pick;
}

/** Refuse a bound Combo route/child once its admitted namespace leaves the live config. */
export function comboExpectedBindingRemoval(
  expected: { namespace: string; accountId: string } | undefined,
  route: { codexAccountNamespace?: string; codexAccountId?: string },
  config: OcxConfig,
): Response | undefined {
  const binding = expected ?? (route.codexAccountNamespace !== undefined && route.codexAccountId !== undefined
    ? { namespace: route.codexAccountNamespace, accountId: route.codexAccountId } : undefined);
  if (!binding || hasCodexAccountNamespace(config.codexAccountNamespaces, binding.namespace)) return undefined;
  return comboUnavailableResponse("No available targets for combo");
}

function admittedSelectionConfig(config: OcxConfig, admitted: Map<string, string>): OcxConfig {
  if (admitted.size === 0) return config;
  return new Proxy(config, {
    get(target, property, receiver) {
      if (property !== "codexAccountNamespaces") return Reflect.get(target, property, receiver);
      const live = target.codexAccountNamespaces;
      return live && Object.fromEntries(Object.entries(live).map(([namespace, accountId]) => [
        namespace, admitted.get(namespace) ?? accountId,
      ]));
    },
  });
}

/** Selection view that keeps admitted accounts while still seeing live namespace existence. */
export function admittedBindingSelectionConfig(
  config: OcxConfig,
  bindings: ReadonlyMap<string, ComboCodexAccountBinding>,
): OcxConfig {
  if (bindings.size === 0) return config;
  const admitted = new Map<string, string>();
  for (const binding of bindings.values()) admitted.set(binding.namespace, binding.accountId);
  return admittedSelectionConfig(config, admitted);
}

/** Selection view pinned to the namespace binding carried by one already-admitted route. */
export function admittedRouteSelectionConfig(
  config: OcxConfig,
  route: { codexAccountNamespace?: string; codexAccountId?: string },
): OcxConfig {
  return route.codexAccountNamespace !== undefined && route.codexAccountId !== undefined
    ? admittedSelectionConfig(config, new Map([[route.codexAccountNamespace, route.codexAccountId]]))
    : config;
}

export function routeAdmittedComboTarget(
  config: OcxConfig,
  bindings: ReadonlyMap<string, ComboCodexAccountBinding>,
  target: Pick<NormalizedComboTarget, "provider" | "model">,
): RouteResult {
  return routeComboTargetModel(config, target, bindings.get(targetKey(target)));
}

/** Preserve the admitted namespace identity even after its live binding disappears. */
export function resolvedAdmittedComboDestination(config: OcxConfig, bindings: ReadonlyMap<string, ComboCodexAccountBinding>, target: Pick<NormalizedComboTarget, "provider" | "model">) {
  const binding = bindings.get(targetKey(target));
  return resolvedComboDestination(binding ? {
    ...config,
    codexAccountNamespaces: { ...config.codexAccountNamespaces, [binding.namespace]: binding.accountId },
  } : config, target);
}

export function boundComboTargetRoute(
  config: OcxConfig,
  bindings: ReadonlyMap<string, ComboCodexAccountBinding>,
  target: Pick<NormalizedComboTarget, "provider" | "model">,
): RouteResult | undefined {
  const binding = bindings.get(targetKey(target));
  if (!binding) return undefined;
  try { return routeComboTargetModel(config, target, binding); } catch { return undefined; }
}
