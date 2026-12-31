import type { BrowserLaunch } from "../../oauth-browser-launch";

/** Login hint carried by the providers page while an account-row login is in flight. */
export type CatalogLoginHint = {
  provider: string;
  url?: string;
  instructions?: string;
  deviceCode?: string;
  browserLaunch?: BrowserLaunch;
};

/** The account-row kinds the catalog renders; only OAuth rows own a login hint. */
type CatalogRowKind = "oauth" | "key" | "codex";

export function shouldShowLoginHint(
  row: { id: string; kind: CatalogRowKind },
  busyProvider: string | null,
  hint: CatalogLoginHint | null | undefined,
): boolean {
  if (!hint) return false;
  if (row.kind !== "oauth") return false;
  if (busyProvider !== row.id) return false;
  return hint.provider === row.id;
}
