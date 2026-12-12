/** Status of a key as a badge. An active key shows nothing in the list, so only exceptions stand out. */
import { useT } from "../../i18n/shared";
import type { ApiKeyStatus } from "../../pages/api-keys-utils";

export default function ApiKeyStatusBadge({ status, quietWhenActive = false }: { status?: ApiKeyStatus; quietWhenActive?: boolean }) {
  const t = useT();
  const resolved = status ?? "active";
  if (resolved === "active" && quietWhenActive) return null;
  const tone = resolved === "active" ? "badge-green" : resolved === "expired" ? "badge-amber" : "badge-muted";
  return <span className={`badge ${tone}`}>{t(`apiKeyPolicy.status.${resolved}`)}</span>;
}

