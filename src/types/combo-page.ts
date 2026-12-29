import type { ReplyLabelSettings } from "../combos/reply-label";

/** Settings owned by the dashboard's Combos page. */
export interface OcxComboPageConfig {
  /** Provider names the dashboard's suggested combos leave out (Combos page). */
  comboSuggestionExcludedProviders?: string[];
  /** Explicit opt-in for final Codex HTTP replies. Kept on disable to recognize replayed labels. */
  routedReplyLabels?: ReplyLabelSettings;
}
