/** Terminal columns a cell occupies. Korean, Chinese, Japanese and most emoji take two per character. */
export function cellWidth(text: string): number {
  return Bun.stringWidth(text);
}

/** Pad a cell to a column width measured with `cellWidth`; `String.padEnd` counts code units instead. */
export function padCell(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - cellWidth(text)));
}
