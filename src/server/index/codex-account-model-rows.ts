import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers-destination";

/** One `<selector>/<model>` row of the OpenAI list shape. */
export interface CodexAccountModelRow {
  readonly id: string;
  /** The native slug whose metadata the row reuses. */
  readonly metadataId: string;
  /** The `provider/model` key scopes and budgets match for the row, published as `policy_id`. */
  readonly policyId: string;
}

/**
 * The account-qualified native rows the raw `/v1/models` list publishes for each visible Codex
 * account selector, minus disabled natives and disabled exact rows.
 *
 * A selector picks the account a turn bills and is no provider: the row routes to the native
 * OpenAI provider, which is the destination key scopes and budgets match. The row carries that
 * destination as `policy_id`, read only by the dashboard's key policy pickers. It stays out of
 * `native_id`: route-intent, Claude Desktop and DSH projections route a row by that field, and
 * would collapse every selector, and every effort row, onto the one native OpenAI model.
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
      return disabledModels.has(id) ? [] : [{ id, metadataId, policyId: `${OPENAI_CODEX_PROVIDER_ID}/${metadataId}` }];
    })
  );
}
