export function validSelector(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256 && !/^-|[\s\p{Cc}\p{Cf}]/u.test(id);
}

// Use public IDs verbatim, including aliases. A provider's internal model name
// can route differently if another provider offers the same name.
export function visionIds(catalog: unknown): string[] {
  const rows = (catalog as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) return [];
  const ids = new Set<string>();
  for (const row of rows) {
    const caps = row?.capabilities;
    if (!validSelector(row?.id) || caps?.supports_vision === false) continue;
    const modalities = caps?.input_modalities;
    if (Array.isArray(modalities) ? modalities.includes("image") : caps?.supports_vision === true) ids.add(row.id);
  }
  return [...ids].sort();
}
