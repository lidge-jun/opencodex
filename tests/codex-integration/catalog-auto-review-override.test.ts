import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  describeAutoReviewModels,
  finalizeAutoReviewModelOverride,
  resolveAutoReviewOverrideSelector,
} from "../../src/codex/catalog/auto-review";
import type { RawEntry } from "../../src/codex/catalog/parsing";
import type { OcxConfig } from "../../src/types";

/**
 * The global override block (Models settings -> Auto-review override) is the GUI-facing
 * selector. It has to sit between provider stamps and Codex's own root `auto_review_model`,
 * and disabling it must fall back rather than leave the previous stamp behind.
 */
const OVERRIDE = "9router/ocg-muse-spark-1.3-contributor";
const ROOT = "9router/ocg-deepseek-v4.1-flash";

let home: string | undefined;
let previousHome: string | undefined;

/** A temp CODEX_HOME so the root-selector fallback reads a fixture, never the developer's config. */
function codexHomeWith(rootModel: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-auto-review-"));
  writeFileSync(join(dir, "config.toml"), `auto_review_model = "${rootModel}"\n`);
  return dir;
}

function rows(): RawEntry[] {
  // The override target must exist in the final catalog, so the fixture carries it as a row.
  return [
    { slug: "gpt-5.6-sol" },
    { slug: "9router/ocg-deepseek-v4.1-flash" },
    { slug: OVERRIDE },
  ] as unknown as RawEntry[];
}

function configWith(block: OcxConfig["autoReviewOverride"], providers: OcxConfig["providers"] = {}): Pick<OcxConfig, "providers" | "autoReviewOverride"> {
  return { providers, autoReviewOverride: block };
}

beforeEach(() => { previousHome = process.env.CODEX_HOME; });
afterEach(() => {
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  if (home) { rmSync(home, { recursive: true, force: true }); home = undefined; }
});

describe("resolveAutoReviewOverrideSelector", () => {
  test("returns a trimmed selector only while the block is enabled and nonblank", () => {
    expect(resolveAutoReviewOverrideSelector(configWith({ enabled: true, model: ` ${OVERRIDE} ` }))).toBe(OVERRIDE);
    expect(resolveAutoReviewOverrideSelector(configWith({ enabled: true, model: "   " }))).toBeUndefined();
    expect(resolveAutoReviewOverrideSelector(configWith({ enabled: false, model: OVERRIDE }))).toBeUndefined();
    expect(resolveAutoReviewOverrideSelector(configWith({}))).toBeUndefined();
    expect(resolveAutoReviewOverrideSelector(undefined)).toBeUndefined();
  });
});

describe("finalizeAutoReviewModelOverride with the global override", () => {
  test("stamps every unowned row and wins over Codex's root selector", () => {
    home = codexHomeWith(ROOT);
    process.env.CODEX_HOME = home;
    const models = rows();
    const result = finalizeAutoReviewModelOverride(models, [], configWith({ enabled: true, model: OVERRIDE }));
    expect(result).toBe("applied");
    for (const row of models) expect(row.auto_review_model_override).toBe(OVERRIDE);
  });

  test("falls back to Codex's root selector when the block is disabled", () => {
    home = codexHomeWith(ROOT);
    process.env.CODEX_HOME = home;
    const models = rows();
    finalizeAutoReviewModelOverride(models, [], configWith({ enabled: false, model: OVERRIDE }));
    for (const row of models) expect(row.auto_review_model_override).toBe(ROOT);
  });

  test("an enabled blank selector keeps the root fallback", () => {
    home = codexHomeWith(ROOT);
    process.env.CODEX_HOME = home;
    const models = rows();
    finalizeAutoReviewModelOverride(models, [], configWith({ enabled: true, model: "   " }));
    for (const row of models) expect(row.auto_review_model_override).toBe(ROOT);
  });

  test("disabling a global override replaces its previous catalog stamps", () => {
    home = codexHomeWith(ROOT);
    process.env.CODEX_HOME = home;
    const models = rows();
    finalizeAutoReviewModelOverride(models, [], configWith({ enabled: true, model: OVERRIDE }));
    finalizeAutoReviewModelOverride(models, [], configWith({ enabled: false, model: OVERRIDE }));
    for (const row of models) expect(row.auto_review_model_override).toBe(ROOT);
  });

  test("per-model, provider, global and root choices retain their precedence", () => {
    home = codexHomeWith(ROOT);
    process.env.CODEX_HOME = home;
    const models = rows();
    finalizeAutoReviewModelOverride(models, [], configWith(
      { enabled: true, model: OVERRIDE },
      { "9router": {
        adapter: "openai-responses", baseUrl: "https://router.example.test/v1",
        autoReviewModel: "gpt-5.6-sol",
        autoReviewModelOverrides: { "ocg-deepseek-v4.1-flash": OVERRIDE },
      } } as unknown as OcxConfig["providers"],
    ));
    expect(models.find(row => row.slug === ROOT)?.auto_review_model_override).toBe(OVERRIDE);
    expect(models.find(row => row.slug === OVERRIDE)?.auto_review_model_override).toBe("gpt-5.6-sol");
    expect(models.find(row => row.slug === "gpt-5.6-sol")?.auto_review_model_override).toBe(OVERRIDE);
  });

  test("a provider-scoped stamp keeps its precedence over the global override", () => {
    home = codexHomeWith(ROOT);
    process.env.CODEX_HOME = home;
    const models = rows();
    finalizeAutoReviewModelOverride(models, [], configWith(
      { enabled: true, model: OVERRIDE },
      { "9router": { adapter: "openai-responses", baseUrl: "https://router.example.test/v1", autoReviewModel: "gpt-5.6-sol" } } as unknown as OcxConfig["providers"],
    ));
    const routed = models.find(row => row.slug === "9router/ocg-deepseek-v4.1-flash");
    expect(routed?.auto_review_model_override).toBe("gpt-5.6-sol");
  });
});

describe("describeAutoReviewModels (#9489)", () => {
  const providers = (fields: Record<string, unknown>) => ({
    "9router": { adapter: "openai-responses", baseUrl: "https://router.example.test/v1", ...fields },
  }) as unknown as OcxConfig["providers"];
  const bySlug = (described: ReturnType<typeof describeAutoReviewModels>) => new Map(described.map(row => [row.slug, row]));

  test("reports the writer's target and source for every precedence level", () => {
    home = codexHomeWith(ROOT);
    process.env.CODEX_HOME = home;
    const target = configWith({ enabled: true, model: OVERRIDE }, providers({
      autoReviewModel: "gpt-5.6-sol",
      autoReviewModelOverrides: { "ocg-deepseek-v4.1-flash": OVERRIDE },
    }));
    const described = bySlug(describeAutoReviewModels(rows(), target));
    expect(described.get(ROOT)).toEqual({ slug: ROOT, provider: "9router", modelKey: "ocg-deepseek-v4.1-flash", target: OVERRIDE, source: "model" });
    expect(described.get(OVERRIDE)).toMatchObject({ provider: "9router", target: "gpt-5.6-sol", source: "provider" });
    expect(described.get("gpt-5.6-sol")).toEqual({ slug: "gpt-5.6-sol", target: OVERRIDE, source: "global" });
    // Same answer the catalog writer stamps.
    const stamped = rows();
    finalizeAutoReviewModelOverride(stamped, [], target);
    for (const row of stamped) expect(described.get(row.slug as string)?.target).toBe(row.auto_review_model_override as string);
  });

  test("Codex's root selector is the source when the global block is off", () => {
    home = codexHomeWith(ROOT);
    process.env.CODEX_HOME = home;
    const described = bySlug(describeAutoReviewModels(rows(), configWith({ enabled: false, model: OVERRIDE })));
    expect(described.get("gpt-5.6-sol")).toEqual({ slug: "gpt-5.6-sol", target: ROOT, source: "codex_config" });
  });

  test("invalid and unresolved selectors fall through instead of being shown", () => {
    const described = bySlug(describeAutoReviewModels(rows(), configWith({ enabled: true, model: "missing/reviewer" }, providers({
      autoReviewModel: "has space/invalid",
      autoReviewModelOverrides: { "ocg-deepseek-v4.1-flash": "9router/not-in-catalog" },
    })), () => null));
    expect(described.get(ROOT)).toMatchObject({ target: null, source: "none" });
    expect(described.get("gpt-5.6-sol")).toMatchObject({ target: null, source: "none" });
  });

  test("an override keyed by the model alias applies to the row", () => {
    const described = bySlug(describeAutoReviewModels(rows(), configWith({}, providers({
      modelAliases: { "ocg-deepseek-v4.1-flash": "flash" },
      autoReviewModelOverrides: { flash: OVERRIDE },
    })), () => null));
    expect(described.get(ROOT)).toMatchObject({ target: OVERRIDE, source: "model" });
  });

  test("a leftover stamp on a routed row is never reported as native", () => {
    const stamped = rows();
    finalizeAutoReviewModelOverride(stamped, [], configWith({}, providers({ autoReviewModel: "gpt-5.6-sol" })));
    expect(stamped.find(row => row.slug === ROOT)?.auto_review_model_override).toBe("gpt-5.6-sol");
    const described = bySlug(describeAutoReviewModels(stamped, configWith({}), () => null));
    expect(described.get(ROOT)).toMatchObject({ target: null, source: "none" });
  });

  test("a native row keeps its own upstream reviewer when nothing applies", () => {
    const models = [{ slug: "gpt-5.6-sol", auto_review_model_override: "gpt-5.6-luna" }, { slug: "gpt-5.6-luna" }] as unknown as RawEntry[];
    const described = bySlug(describeAutoReviewModels(models, configWith({}), () => null));
    expect(described.get("gpt-5.6-sol")).toEqual({ slug: "gpt-5.6-sol", target: "gpt-5.6-luna", source: "native" });
    expect(described.get("gpt-5.6-luna")).toEqual({ slug: "gpt-5.6-luna", target: null, source: "none" });
  });

  test("describing is silent and leaves the rows untouched", () => {
    const models = rows();
    const before = JSON.stringify(models);
    const warn = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    try {
      describeAutoReviewModels(models, configWith({}, providers({ autoReviewModel: "9router/missing" })), () => null);
    } finally {
      console.warn = warn;
    }
    expect(warnings).toEqual([]);
    expect(JSON.stringify(models)).toBe(before);
  });
});
