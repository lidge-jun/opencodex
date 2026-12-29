import type { OcxConfig } from "../../types";
import { isEffectiveCodexReserve } from "../loopback-target";
import { NATIVE_RESERVE_MODEL } from "./native-models";

/** Why an opted-in install still gets no Luna Reserve row. */
export type ReserveCatalogSuppressionReason =
  | "no-canonical-openai-provider"
  | "account-picker-disabled"
  | "no-account-namespaces"
  | "no-main-account-selector";

type ReserveSuppressionConfig = Pick<
  OcxConfig,
  | "runtimeRole"
  | "hostname"
  | "unauthenticatedLoopbackListener"
  | "codexDesktopAuthless"
  | "codexReserveEnabled"
  | "codexReserveMigration"
  | "codexAccountNamespaces"
  | "codexAccountPickerEnabled"
>;

export interface ReserveSuppressionInput {
  /** Already resolved by the caller; passed in so this module stays off the metadata graph. */
  includeAccountBoundNativeOpenAi: boolean;
  mainSelectors: readonly string[];
}

export function reserveCatalogSuppressionReason(
  config: ReserveSuppressionConfig,
  input: ReserveSuppressionInput,
): ReserveCatalogSuppressionReason | undefined {
  if (!isEffectiveCodexReserve(config) || input.mainSelectors.length > 0) return undefined;
  if (!input.includeAccountBoundNativeOpenAi) return "no-canonical-openai-provider";
  if (config.codexAccountPickerEnabled === false) return "account-picker-disabled";
  if (Object.keys(config.codexAccountNamespaces ?? {}).length === 0) return "no-account-namespaces";
  return "no-main-account-selector";
}

const SUPPRESSION_TEXT: Readonly<Record<ReserveCatalogSuppressionReason, {
  cause: string;
  action: string;
}>> = {
  "no-canonical-openai-provider": {
    cause: "no enabled canonical OpenAI provider can serve account-qualified native routes",
    action: "Enable the built-in \"openai\" provider with forwarded ChatGPT auth.",
  },
  "account-picker-disabled": {
    cause: "the Codex account picker is turned off (codexAccountPickerEnabled is false)",
    action: "Set codexAccountPickerEnabled to true to generate the default account selectors.",
  },
  "no-account-namespaces": {
    cause: "no Codex account selectors are configured (codexAccountNamespaces is empty)",
    action: "Enable the Codex account picker once to generate the default account selectors.",
  },
  "no-main-account-selector": {
    cause: "no configured selector in codexAccountNamespaces targets the main Codex account",
    action: "Map one selector to the main Codex account.",
  },
};

const warnedReserveSuppression = new Set<string>();

/** Test seam: the warn-once memory is process-global, so a case needs to be able to clear it. */
export function resetReserveSuppressionWarningsForTests(): void {
  warnedReserveSuppression.clear();
}

export function warnReserveSuppressedOnce(reason: ReserveCatalogSuppressionReason): void {
  if (warnedReserveSuppression.has(reason)) return;
  warnedReserveSuppression.add(reason);
  const text = SUPPRESSION_TEXT[reason];
  console.warn(
    `[opencodex] catalog sync: authless Codex Desktop routing is on, but the Luna Reserve row `
      + `(<selector>/${NATIVE_RESERVE_MODEL}) is not being written because ${text.cause}. `
      + `The Reserve projection is account-qualified and needs a selector for the main Codex `
      + `account. ${text.action}`,
  );
}
