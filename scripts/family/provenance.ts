/** The notices that go with the imported files. */
import { FamilyError, LICENSES_DIR, isWithin, type FamilyLock } from "./lock";

const isRow = (line: string): boolean => /^\s*\|/.test(line);
const isDivider = (line: string): boolean => /^\s*\|[\s:|-]+\|?\s*$/.test(line);
const firstCell = (row: string): string => row.replace(/^\s*\|/, "").split(/(?<!\\)\|/)[0] ?? "";

/**
 * The rows of the upstream provenance file that belong to an imported file. A row belongs when its first
 * column names the file, or when the heading above it names the crate, because the rows of such a section
 * give paths relative to that crate.
 */
export function filterProvenance(source: string, lock: Pick<FamilyLock, "upstream" | "trees" | "files">): string {
  const imported = [...lock.trees, ...lock.files].map(item => item.path);
  const crates = lock.trees.map(item => item.path.split("/").at(-1)!);
  const names = (text: string): string[] => text.split(/[^\w./@+-]+/).map(word => word.replace(/[.:]+$/, "")).filter(Boolean);
  // A name without a folder, such as LICENSE, also occurs in rows about other projects. It has to stand alone.
  const belongs = (row: string): boolean => imported.includes(firstCell(row).replaceAll("`", "").trim())
    || names(firstCell(row)).some(name => (name.includes("/") && imported.includes(name)) || lock.trees.some(tree => isWithin(name, tree.path)));
  const out: string[] = [
    "# Provenance", "",
    "The rows of docs/PROVENANCE.md in " + lock.upstream.repository + " at commit",
    lock.upstream.commit + " that describe the files in this folder.",
    "Written by scripts/family. Do not edit it.",
  ];
  let heading = "";
  let headingWritten = "";
  // The heading that names an imported crate. It covers the deeper headings below it as well.
  let crate: { heading: string; level: number } | null = null;
  let header: string[] = [];
  let headerWritten = false;
  const lines = source.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (/^#{1,6} /.test(line)) {
      heading = line;
      const level = line.indexOf(" ");
      if (crate && level <= crate.level) crate = null;
      if (!crate && names(line).some(name => crates.includes(name))) crate = { heading, level };
      header = [];
    } else if (isRow(line)) {
      if (isDivider(lines[index + 1] ?? "")) { header = [line, lines[index + 1]!]; headerWritten = false; continue; }
      if (isDivider(line) || !(crate || belongs(line))) continue;
      if (crate && crate.heading !== heading && !out.includes(crate.heading)) out.push("", crate.heading);
      if (headingWritten !== heading) { out.push("", heading); headingWritten = heading; headerWritten = false; }
      if (!headerWritten) { out.push("", ...header); headerWritten = true; }
      out.push(line);
    } else if (line.trim() === "") header = [];
  }
  return out.join("\n") + "\n";
}

/** The license texts that NOTICE or the provenance rows name. */
export function requiredLicenses(texts: readonly string[], exists: (path: string) => boolean): string[] {
  const found = new Set<string>();
  for (const text of texts) for (const match of text.matchAll(/\bLICENSES\/[A-Za-z0-9_.@+-]*[A-Za-z0-9_+]/g)) found.add(match[0]);
  const missing = [...found].filter(path => !exists(path));
  if (missing.length) throw new FamilyError("the notices name license texts that upstream does not have: " + missing.join(", "));
  return [...found].sort();
}
export const isLicenseText = (path: string): boolean => path.startsWith(LICENSES_DIR + "/");
