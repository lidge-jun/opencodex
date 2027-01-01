/** Status of a key as a badge. An active key shows nothing in the list, so only exceptions stand out. */
import { useT } from "../../i18n/translation-context";
import type { ApiKeyStatus } from "../../pages/api-key-policy";

export default function ApiKeyStatusBadge({ status, quietWhenActive = false }: { status?: ApiKeyStatus; quietWhenActive?: boolean }) {
  const t = useT();
  const resolved = status ?? "active";
  if (resolved === "active" && quietWhenActive) return null;
  const tone = resolved === "active" ? "badge-green" : resolved === "expired" ? "badge-amber" : "badge-muted";
  return <span className={`badge ${tone}`}>{t(`apiKeyPolicy.status.${resolved}`)}</span>;
}

