import { expect, test } from "bun:test";
import { applyProviderConfigHints } from "../../src/codex/catalog/model-hints";
import { deriveEntry } from "../../src/codex/catalog/derive-entry";
import { upstreamNativeEntry } from "../../src/codex/catalog/metadata";
import {
  catalogEntryEfforts, clampCatalogModelsToObservedCodexSupport, supportedCodexReasoningEffortsFromObservedCatalog,
} from "../../src/codex/catalog/effort";

function row(opted: boolean) {
  const id = "gpt-6.3-astra";
  const provider = {
    adapter: "openai-chat" as const,
    baseUrl: "https://example.test/v1",
    modelReasoningEfforts: opted ? { [id]: ["low", "high", "persistent"] } : undefined,
  };
  const model = applyProviderConfigHints("example", provider, { provider: "example", id });
  return deriveEntry(upstreamNativeEntry(id), `example/${id}`, "Example", 1, model);
}

test("a newer desktop bundle keeps opted-in Persistent when the configured CLI predates it", () => {
  const catalog = { models: [{ slug: "gpt-6.2-sol", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] }] };
  const desktop = "/Applications/Codex.app";
  const userDesktop = "/Users/test/Applications/Codex.app";
  function project(cli: string | null, app: string, version: string, mode?: "alternate" | "missing" | "probe") {
    const supported = supportedCodexReasoningEffortsFromObservedCatalog(mode === "missing" ? null : catalog, cli);
    const entry = row(true);
    const ordinary = row(false);
    const custom = { slug: "example/custom", supported_reasoning_levels: [{ effort: "high" }, { effort: "future" }] };
    const priorDefault = entry.default_reasoning_level;
    const messages = structuredClone(entry.model_messages);
    expect(catalogEntryEfforts(entry)).toContain("persistent");
    clampCatalogModelsToObservedCodexSupport([entry, ordinary, custom], supported, cli, {
      platform: "darwin",
      env: { HOME: "/Users/test", OPENCODEX_HOME: mode === "alternate" ? "/fixture" : undefined },
      commandCandidates: mode === "probe" ? () => ["/fixture/codex"] : undefined,
      readFileSync(path) {
        if (path === `${app}/Contents/Resources/codex-cli/codex-package.json`) return JSON.stringify({ version });
        if (path.startsWith("/Applications/ChatGPT.app/")) return '{"version":"0.173.0"}';
        if (path.startsWith("/Users/test/Applications/ChatGPT.app/")) return "{";
        throw new Error("ENOENT");
      },
    });
    expect(catalogEntryEfforts(ordinary)).not.toContain("persistent");
    expect(entry.default_reasoning_level).toBe(priorDefault);
    expect(entry.model_messages).toEqual(messages);
    expect(supported?.has("persistent")).toBe(mode === "missing" ? undefined : cli === "0.177.0");
    return { persistent: catalogEntryEfforts(entry).includes("persistent"), future: catalogEntryEfforts(custom).includes("future") };
  }
  expect(project("0.177.0", desktop, "0.173.0")).toEqual({ persistent: true, future: true });
  expect(project("0.173.0", desktop, "0.177.0-alpha.1")).toEqual({ persistent: false, future: true });
  expect(project("0.173.0", desktop, "0.180.0-bad..version")).toEqual({ persistent: false, future: true });
  for (const mode of ["alternate", "probe"] as const) {
    expect(project("0.173.0", desktop, "0.180.0", mode)).toEqual({ persistent: false, future: true });
  }
  expect(project(null, desktop, "0.180.0", "missing")).toEqual({ persistent: true, future: false });
  for (const cli of [null, "0.137.0", "0.138.0-alpha.1"]) {
    expect(project(cli, desktop, "0.180.0")).toEqual({ persistent: false, future: false });
  }
  expect(project("0.173.0", desktop, "0.180.0-alpha.5.1")).toEqual({ persistent: true, future: true });
  expect(project("0.138.0", userDesktop, "0.177.0")).toEqual({ persistent: true, future: true });
  expect(project("0.173.0", desktop, "0.177.0+mac-arm64")).toEqual({ persistent: true, future: true });
  expect(project("0.173.0", desktop, "0.177.0-rc.1+mac-arm64")).toEqual({ persistent: false, future: true });
  for (const effort of ["", " \t "]) {
    const slug = "gpt-6.2-sol";
    const levels = { models: [{ slug, supported_reasoning_levels: [{ effort }] }] };
    const defaults = { models: [{ slug, default_reasoning_level: effort }] };
    expect(supportedCodexReasoningEffortsFromObservedCatalog(levels, "0.173.0")).toBeNull();
    expect(supportedCodexReasoningEffortsFromObservedCatalog(defaults, "0.177.0")).toBeNull();
  }
});
