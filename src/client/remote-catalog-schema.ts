export function remoteCatalogProblem(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "Hub catalog response was invalid";
  const models = (value as Record<string, unknown>).models;
  if (!Array.isArray(models) || models.length > 2_000) return "Hub catalog model list was invalid";
  const slugs = new Set<string>();
  for (const row of models) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return "Hub catalog model row was invalid";
    const slug = (row as Record<string, unknown>).slug;
    if (typeof slug !== "string" || !slug.trim() || /[\x00-\x1f\x7f]/.test(slug) || slugs.has(slug)) {
      return "Hub catalog model slug was invalid";
    }
    slugs.add(slug);
  }
  return undefined;
}
