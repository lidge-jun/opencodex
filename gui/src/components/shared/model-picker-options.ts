import type { ReactNode } from "react";
import { modelLabel } from "../../model-display";
import type { SelectOption } from "../../ui";

/**
 * Ensures a currently saved/selected value remains present in a `Select` option list even
 * when it is no longer in the live available catalog (stale/offline/custom values).
 */
export function withStaleSelectOption(
  options: readonly SelectOption[],
  current: string,
  config?: {
    formatLabel?: (value: string) => ReactNode;
    placement?: "append" | "prepend";
    disabled?: boolean;
  },
): SelectOption[] {
  if (!current || options.some(option => option.value === current)) return [...options];
  const stale: SelectOption = {
    value: current,
    label: config?.formatLabel ? config.formatLabel(current) : current,
    ...(config?.disabled ? { disabled: true } : {}),
  };
  return config?.placement === "prepend" ? [stale, ...options] : [...options, stale];
}

/**
 * Builds model `SelectOption[]` from raw model IDs, keeping `ReactNode` labels from
 * `modelLabel()` intact (never coerced with `String()`, which renders `[object Object]`
 * for icon-bearing slugs).
 */
export function buildModelSelectOptions(
  available: readonly string[] | undefined,
  config?: {
    unsetLabel?: ReactNode;
    unsetDisabled?: boolean;
    extraPrefix?: readonly SelectOption[];
    current?: string;
    formatLabel?: (model: string) => ReactNode;
    formatStale?: (value: string) => ReactNode;
    stalePlacement?: "append" | "prepend";
    staleDisabled?: boolean;
  },
): SelectOption[] {
  const format = config?.formatLabel ?? modelLabel;
  const seen = new Set<string>();
  const modelOptions: SelectOption[] = [];
  for (const model of available ?? []) {
    if (!model || seen.has(model)) continue;
    seen.add(model);
    modelOptions.push({ value: model, label: format(model) });
  }
  const withStale = config?.current
    ? withStaleSelectOption(modelOptions, config.current, {
      formatLabel: config.formatStale ?? format,
      placement: config.stalePlacement ?? "append",
      disabled: config.staleDisabled,
    })
    : modelOptions;

  const prefix: SelectOption[] = [];
  if (config?.unsetLabel !== undefined) {
    prefix.push({
      value: "",
      label: config.unsetLabel,
      ...(config.unsetDisabled ? { disabled: true } : {}),
    });
  }
  if (config?.extraPrefix?.length) prefix.push(...config.extraPrefix);
  return [...prefix, ...withStale];
}

/**
 * Background-helper picker options with an empty unset option and ReactNode model labels.
 */
export function backgroundHelperOptions(
  available: readonly string[] | undefined,
  unsetLabel: string,
): SelectOption[] {
  return buildModelSelectOptions(available, { unsetLabel });
}
