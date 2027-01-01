import { useT } from "../i18n/translation-context";
import { Notice } from "../ui";
import { readUsageMetadata } from "../usage-summary-resource";

export function UsageIncompleteNotice({ data }: { data: unknown }) {
  const t = useT();
  const { usageIncomplete, usageLedgerFull, usageSummaryOnlyRequests } = readUsageMetadata(data);
  const warnings = [];
  if (usageIncomplete) warnings.push(t("usage.incomplete"));
  if (usageLedgerFull) warnings.push(t("usage.ledgerFull"));
  if (usageSummaryOnlyRequests) warnings.push(t("usage.summaryOnly"));
  return warnings.length ? <Notice tone="warn">{warnings.join(" ")}</Notice> : null;
}
