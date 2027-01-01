import { cellWidth, padCell } from "./table-cells";

/** Left-aligned columns, two spaces apart. */
export function formatColumns(header: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  const widths = header.map((title, index) => Math.max(cellWidth(title), ...rows.map(row => cellWidth(row[index]!))));
  return [header, ...rows].map(row => row.map((cell, index) => padCell(cell, widths[index]!)).join("  ").trimEnd()).join("\n");
}

/** ISO time for epoch milliseconds, or `-` when there is none. */
export function isoTime(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "-";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "-" : date.toISOString();
}
