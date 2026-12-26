import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { typecheckClassicDashboard } from "./classic-typecheck";

const guiDir = join(import.meta.dir, "..");

describe("classic dashboard overlay typecheck", () => {
  const baseline = typecheckClassicDashboard();

  test("passes with zero diagnostics across classic/src and reachable shared src modules", () => {
    if (baseline.diagnostics.length > 0) {
      throw new Error(baseline.formatted);
    }
    expect(baseline.diagnostics).toEqual([]);
  }, 30_000);

  test("catches both classic-to-shared and shared-to-classic overlay mismatches", () => {
    // 1) Shared module -> classic overlay component mismatch: drop `size` from classic Select.
    const classicUi = readFileSync(join(guiDir, "classic/src/ui.tsx"), "utf8");
    const brokenUi = classicUi.replace(/\bsize\?:\s*"sm";?/, "");
    expect(brokenUi).not.toBe(classicUi);
    const sharedToClassic = typecheckClassicDashboard({
      virtualFiles: { "classic/src/ui.tsx": brokenUi },
      diagnosticTarget: "src/pages/shadow-call-follow-conversation.tsx",
      oldProgram: baseline.program,
    });
    expect(sharedToClassic.diagnostics.length).toBeGreaterThan(0);
    expect(sharedToClassic.formatted).toContain("shadow-call-follow-conversation.tsx");
    expect(sharedToClassic.formatted).toContain("size");

    // 2) Classic module -> shared contract mismatch: omit a required key from classic Models.tsx.
    const classicModels = readFileSync(join(guiDir, "classic/src/pages/Models.tsx"), "utf8");
    const brokenModels = classicModels.replace('  compatibility: "models.subtitle.compatibility",\n', "");
    expect(brokenModels).not.toBe(classicModels);
    const classicToShared = typecheckClassicDashboard({
      virtualFiles: { "classic/src/pages/Models.tsx": brokenModels },
      diagnosticTarget: "classic/src/pages/Models.tsx",
      oldProgram: baseline.program,
    });
    expect(classicToShared.diagnostics.length).toBeGreaterThan(0);
    expect(classicToShared.formatted).toContain("classic/src/pages/Models.tsx");
    expect(classicToShared.formatted).toContain("compatibility");
  }, 30_000);
});
