import { describe, expect, test } from "bun:test";
import { EXPORT_CLIENT_IDS } from "../../src/clients/client-ids";
import { buildClientConfigText } from "../../src/clients/config-export";
import { knownOutputBudget, outputBudgetFor } from "../../src/clients/config-export/model-metadata";
import { listManagementModelRows, toExportModel } from "../../src/server/management/model-rows";
import { exportModelsFromProxyRows } from "../../src/cli/export-command";
import { opencodeCatalogFromProxyRows } from "../../src/cli/opencode";
import { routedProviderConfig } from "../../src/providers/routed-config";
import type { ExportModel } from "../../src/clients/config-export/contracts";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

describe("an unknown output limit uses the provider's own request default", () => {
  const exported = async (providers: Record<string, unknown>, row: { provider: string; id: string; maxOutputTokens?: number }) => {
    const config = { port: 10100, hostname: "127.0.0.1", defaultProvider: row.provider, providers } as unknown as OcxConfig;
    const rows = (await listManagementModelRows(config, { models: [{ contextWindow: 400_000, ...row }] })).filter(entry => entry.id === row.id);
    const [viaServer] = rows.map(toExportModel);
    for (const [viaCli] of [opencodeCatalogFromProxyRows(rows, config), exportModelsFromProxyRows(rows, config)]) {
      expect(outputBudgetFor(400_000, viaCli!)).toBe(outputBudgetFor(400_000, viaServer!));
    }
    return { config, model: viaServer! };
  };
  const acme = (defaultMaxOutputTokens: number) => ({
    acme: { adapter: "openai-chat", baseUrl: "https://acme.example/v1", defaultMaxOutputTokens },
  });

  test("a larger default replaces the 32000 stand-in, up to half the context window", async () => {
    const { model } = await exported(acme(64_000), { provider: "acme", id: "writer" });
    expect([400_000, 128_000, 100_000, 64_000, 50_000, 20_000].map(context => outputBudgetFor(context, model)))
      .toEqual([64_000, 64_000, 50_000, 32_000, 32_000, 20_000]);
  });

  test("only the clients that must name a number change, and none gets the internal field", async () => {
    const { config, model } = await exported(acme(64_000), { provider: "acme", id: "writer" });
    const { defaultMaxTokens: _unused, ...without } = model;
    const text = (client: (typeof EXPORT_CLIENT_IDS)[number], models: ExportModel[]) =>
      buildClientConfigText(client, { baseUrl: "http://127.0.0.1:10100/v1", models, config }).text;
    const changed = EXPORT_CLIENT_IDS.filter(client => {
      const written = text(client, [model]);
      expect(written).not.toContain("defaultMax");
      return written !== text(client, [without]);
    });
    expect(changed).toEqual(["opencode", "pi", "omp", "gajae", "prime", "aside", "omo", "kilo", "gentle-shell"]);
  });

  test("it stays a request default: no client is told the model has a known limit", async () => {
    const { model } = await exported(acme(64_000), { provider: "acme", id: "writer" });
    expect(model).not.toHaveProperty("maxTokens");
    expect(knownOutputBudget(400_000, model)).toBeUndefined();
  });

  test("a small default never lowers the stand-in, and a known limit wins either way", async () => {
    const cheap = await exported(acme(8_192), { provider: "acme", id: "writer" });
    expect(outputBudgetFor(400_000, cheap.model)).toBe(32_000);
    const known = await exported(acme(64_000), { provider: "acme", id: "writer", maxOutputTokens: 16_000 });
    expect(outputBudgetFor(400_000, known.model)).toBe(16_000);
  });

  test("a saved row without the field inherits the registry default only at the registry's destination", async () => {
    const budget = async (provider: string, row: OcxProviderConfig) => {
      const { model } = await exported({ [provider]: row }, { provider, id: "vendor/unlisted-model" });
      expect(model.defaultMaxTokens).toBe(routedProviderConfig(provider, row).defaultMaxOutputTokens);
      return outputBudgetFor(400_000, model);
    };
    expect(await budget("command-code", { adapter: "command-code", baseUrl: "https://api.commandcode.ai", authMode: "oauth" })).toBe(64_000);
    const preset = { adapter: "openai-chat", baseUrl: "https://nodehelix.io/api/v1", apiKey: "test-key" } as const;
    expect(await budget("nodehelix", preset)).toBe(32_768);
    expect(await budget("nodehelix", { ...preset, defaultMaxOutputTokens: 48_000 })).toBe(48_000);
    expect(await budget("renamed", preset)).toBe(32_000);
    expect(await budget("nodehelix", { ...preset, baseUrl: "https://acme.example/v1" })).toBe(32_000);
  });
});
