export const COMPACTION_TRIGGERS = ["manual", "auto"] as const;

/** Exact selectors or a provider-qualified trailing wildcard; never a global wildcard. */
export function validCompactionSourceModels(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length
    && value.every(entry => typeof entry === "string" && entry.length > 0
      && entry === entry.trim() && !/\s/.test(entry)
      && (!entry.includes("*") || /^[^/*]+\/\*$/.test(entry)));
}
