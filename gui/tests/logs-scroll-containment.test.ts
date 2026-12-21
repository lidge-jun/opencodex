import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dir, "../src/pages/Logs.tsx"), "utf8");

/** Class tokens of the element whose className starts with `logs-table-wrap`. */
function scrollContainerClasses(): string[] {
  const match = /className="(logs-table-wrap[^"]*)"/.exec(source);
  if (!match) throw new Error("logs-table-wrap scroll container not found in Logs.tsx");
  return match[1].split(/\s+/);
}

/**
 * #9720: the table header carries absolutely positioned `sr-only` labels. When the list's own
 * scroll container is not a containing block, they are placed against an ancestor outside the
 * list's clipping area and stretch the document, so the whole window scrolled into empty space
 * (document 2217 px tall in a 1315 px window) and the virtualized rows lost their anchor.
 */
describe("Logs list is the page's only vertical scroll container", () => {
  test("the header still uses absolutely positioned sr-only labels (the reason for the guard)", () => {
    expect(source).toContain('className="sr-only"');
  });

  test("the list scroll container is a positioning context that clips its own overflow", () => {
    const classes = scrollContainerClasses();
    expect(classes).toContain("relative");
    expect(classes).toContain("overflow-auto");
  });
});
