import { homedir } from "node:os";
import { join } from "node:path";
import { isLoopbackHostname, shouldInjectApiAuthHeader } from "../../codex/loopback-target";
import { absoluteClientPath } from "../client-path";
import type { ExportContext, ManagedContribution, OpencodeLaunchEnv } from "./contracts";
import { LOOPBACK_API_KEY_PLACEHOLDER, OPENCODE_PROVIDER_ID } from "./constants";
import { exportModelList } from "./model-metadata";
import { providerExport } from "./provider-exports";

/**
 * Qoder's configuration directory: `QODER_CONFIG_DIR` when set, otherwise `~/.qoder`
 * (https://docs.qoder.com/cli/settings-reference).
 */
export function qoderHomeDir(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  const override = env.QODER_CONFIG_DIR?.trim();
  if (!override) return join(home, ".qoder");
  return absoluteClientPath(override, home, "QODER_CONFIG_DIR");
}

export function qoderConfigPath(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  return join(qoderHomeDir(env, home), "settings.json");
}

/** Qoder IDE and qodercli share this custom-provider catalog. */
export function buildQoderClientConfig(ctx: ExportContext) {
  if (shouldInjectApiAuthHeader(ctx.config) || !isLoopbackHostname(new URL(ctx.baseUrl).hostname)) {
    throw new Error("Qoder's placeholder API key requires a loopback-only listener.");
  }
  return qoderDocument(ctx);
}

function qoderDocument(ctx: ExportContext) {
  const models = exportModelList(ctx.models, (model, context) => ({
    model: model.namespaced,
    displayName: model.namespaced,
    contextWindow: context ?? 128000,
  }));
  return {
    providers: {
      [OPENCODE_PROVIDER_ID]: {
        type: "openai-compatible",
        protocol: "openai",
        displayName: "opencodex",
        baseUrl: ctx.baseUrl,
        apiKey: LOOPBACK_API_KEY_PLACEHOLDER,
        ...(models[0] ? { defaultModel: models[0].model } : {}),
        // Register each key once; legacy customModels entries shadow this provider.
        models,
      },
    },
  };
}

export type QoderGeneratedConfig = ReturnType<typeof buildQoderClientConfig>;

export const { summarize: summarizeQoder, buildContribution: buildQoderContribution } =
  providerExport("qoder", qoderDocument);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Does an unowned legacy `modelConfigs.customModels` row name a model this contribution's provider catalog exports? */
export function qoderLegacyCatalogCollision(
  doc: unknown,
  contribution: ManagedContribution,
  owned: ReadonlySet<unknown>,
): boolean {
  const provider = contribution.fragments.find(fragment => fragment.path.length === 2
    && fragment.path[0] === "providers" && fragment.path[1] === OPENCODE_PROVIDER_ID)?.value;
  const exported = new Set(isPlainRecord(provider) && Array.isArray(provider.models)
    ? provider.models.flatMap(model => isPlainRecord(model) && typeof model.model === "string" ? [model.model] : [])
    : []);
  const modelConfigs = isPlainRecord(doc) ? doc.modelConfigs : undefined;
  const rows = isPlainRecord(modelConfigs) ? modelConfigs.customModels : undefined;
  if (exported.size === 0 || !Array.isArray(rows)) return false;
  return rows.some(row => isPlainRecord(row) && row.provider === OPENCODE_PROVIDER_ID
    && typeof row.model === "string" && exported.has(row.model) && !owned.has(row));
}
