import type { ReplyLabelSettings } from "../combos/reply-label";

export interface OcxComboPageConfig {
  /** Provider names the dashboard's suggested combos leave out (Combos page). */
  comboSuggestionExcludedProviders?: string[];
  routedReplyLabels?: ReplyLabelSettings;
}
