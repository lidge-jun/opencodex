import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers-destination";

/** One `<selector>/<model>` row of the OpenAI list shape. */
export interface CodexAccountModelRow {
  readonly id: string;
  /** The native slug whose metadata the row reuses. */
  readonly metadataId: string;
  /** The routed `provider/model` the row bills, published as `native_id`. */
  readonly nativeId: string;
}

/**
 * The account-qualified native rows the raw `/v1/models` list publishes for each visible Codex
 * account selector, minus disabled natives and disabled exact rows.
 *
 * A selector picks the account a turn bills and is no provider: the row routes to the native
 * OpenAI provider. It therefore carries that destination as `native_id`, the field a client reads
 * for the routed `provider/model` of a row whose id is not that form; key scopes and budgets
 * match it.
 */
export function codexAccountModelRows(
  accountSelectors: readonly string[],
  slugsBySelector: ReadonlyMap<string, readonly string[]>,
  disabledNatives: ReadonlySet<string>,
  disabledModels: ReadonlySet<string>,
): CodexAccountModelRow[] {
  return accountSelectors.flatMap(selector =>
    (slugsBySelector.get(selector) ?? []).filter(metadataId => !disabledNatives.has(metadataId)).flatMap(metadataId => {
      const id = `${selector}/${metadataId}`;
      return disabledModels.has(id) ? [] : [{ id, metadataId, nativeId: `${OPENAI_CODEX_PROVIDER_ID}/${metadataId}` }];
    })
  );
}
