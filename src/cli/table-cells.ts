import { terminalSafeText } from "../lib/terminal-safe-text";

/** Terminal columns a cell occupies. Korean, Chinese, Japanese and most emoji take two per character. */
export function cellWidth(text: string): number {
  return Bun.stringWidth(text);
}

/** Pad a cell to a column width measured with `cellWidth`; `String.padEnd` counts code units instead. */
export function padCell(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - cellWidth(text)));
}

/** Aligned table lines. Cells are escaped before they are measured, so a control byte cannot shift a column. */
export function tableLines(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const cells = [headers, ...rows].map(row => row.map(cell => terminalSafeText(cell)));
  const widths = headers.map((_, column) => Math.max(...cells.map(row => cellWidth(row[column] ?? ""))));
  return cells.map(row => row.map((cell, column) => padCell(cell, widths[column]!)).join("  ").trimEnd());
}

/** `3d4h`, `2h10m`, `5m`, `<1m`, or `due` once the moment has passed. */
export function compactDuration(ms: number): string {
  if (ms <= 0) return "due";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  return hours > 0 ? (minutes % 60 > 0 ? `${hours}h${minutes % 60}m` : `${hours}h`) : `${minutes}m`;
}

/** Age of a past reading, or `-` when there is none. */
export function compactAge(at: number | null | undefined, now: number): string {
  if (typeof at !== "number" || !Number.isFinite(at)) return "-";
  return now - at < 60_000 ? "just now" : `${compactDuration(now - at)} ago`;
}
