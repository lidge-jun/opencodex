/**
 * Shapes shared by the catalog's Accounts rows. They live here rather than in
 * ProviderCatalog so CatalogAccountRow can import them without a cycle back through
 * the component that renders it.
 */
export type AccountLoginStatus = { loggedIn: boolean; email?: string; error?: string; needsReauth?: boolean };

export type AccountLoginRow = {
  id: string;
  label: string;
  kind: "oauth" | "key" | "codex";
  statusLabel?: string;
  /** Optional deep-link for codex/account-pool management. */
  href?: string;
};

/** Split heterogeneous provider suffixes (`(Claude)`, `· Pool 2`, `- Auth`) into one consistent display pair. */
export function parseCatalogAccountLabel(label: string): { primary: string; qualifier: string | null } {
  const trimmed = label.trim();
  for (const rx of [/^(.+?)\s+·\s+(.+)$/, /^(.+?)\s+-\s+(.+)$/, /^(.+?)\s+\(([^()]+)\)$/]) {
    const match = rx.exec(trimmed);
    if (!match) continue;
    const primary = match[1]!.trim();
    const qualifier = match[2]!.trim();
    if (primary && qualifier) return { primary, qualifier };
  }
  return { primary: trimmed, qualifier: null };
}
