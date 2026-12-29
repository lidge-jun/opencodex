import * as z from "zod/v4";
import { replyLabelLocales } from "../../combos/reply-label";

/** Settings owned by the dashboard's Combos page. A malformed value is dropped, never the config. */
export const comboPageConfigShape = {
  routedReplyLabels: z.strictObject({
    enabled: z.boolean(),
    locale: z.enum(replyLabelLocales),
  }).optional().catch(undefined),
  // Providers the dashboard's suggested combos leave out (Combos page).
  comboSuggestionExcludedProviders: z.array(z.string().trim().min(1).max(256)).max(256)
    .transform((names) => [...new Set(names)]).optional().catch(undefined),
};
