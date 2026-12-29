import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers-destination";

export interface CodexAccountModelRow {
  readonly id: string;
  /** The native slug whose metadata the row reuses. */
  readonly metadataId: string;
  /** The `provider/model` key scopes and budgets match for the row, published as `policy_id`. */
  readonly policyId: string;
}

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
