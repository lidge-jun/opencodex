import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

describe("native fallback account preview sites (source contract)", () => {
  const requestPrepareSource = async (): Promise<string> => Bun.file(
    fileURLToPath(new URL("../../src/server/responses/request-prepare.ts", import.meta.url)),
  ).text();

  test("both fallback preview sites pass the model-eligible account set (#2509)", async () => {
    const source = await requestPrepareSource();

    const previews = source.match(/subagentFallbackAccountPreview = \([^)]*\)/g) ?? [];
    // Two assignment sites: the primary selection path and the encrypted-recovery path.
    expect(previews).toHaveLength(2);
    // Neither may drop the third parameter — that is exactly how recovery lost it.
    for (const preview of previews) {
      expect(preview).toContain("modelEligibleAccountIds");
    }
  });

  test("both sites forward the eligible set into the preview call itself", async () => {
    const source = await requestPrepareSource();

    const forwarded = [...source.matchAll(
      /\{\s*\.\.\.(?:previewSelectionOptions|recoverySelectionOptions),/g,
    )].map(match => {
      const start = match.index ?? 0;
      let depth = 0;
      for (let i = start; i < source.length; i++) {
        if (source[i] === "{") depth += 1;
        else if (source[i] === "}" && (depth -= 1) === 0) {
          return { options: source.slice(start, i + 1), tail: source.slice(i + 1, i + 40) };
        }
      }
      throw new Error("unbalanced selection options literal at offset " + start);
    });

    expect(forwarded).toHaveLength(2);
    for (const { options, tail } of forwarded) {
      expect(options).toContain("modelEligibleAccountIds");
      // Still the PREVIEW call rather than any other object spread from these options: the
      // literal is the argument immediately before `modelId`.
      expect(tail).toMatch(/^,\s*modelId,/);
    }
  });
});
