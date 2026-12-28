/** Where a new UI string goes: the English domain module first, then the same module of every locale. */
export function i18nLocaleFileHint(): string {
  return "src/i18n/locales/<locale>/<domain>.ts for every locale";
}

export function formatHardcodedSnippet(value: string, maxLen = 56): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (!oneLine) return "(empty)";
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

