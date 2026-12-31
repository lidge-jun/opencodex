import { readPath } from "../../integrations/merge";
import { OPENCODE_PROVIDER_ID } from "./constants";
import type { ExportClientId, ExportClientSpec } from "./contracts";

type ProviderPath = readonly [...string[], typeof OPENCODE_PROVIDER_ID];
type ProviderExport = Pick<ExportClientSpec, "summarize" | "buildContribution">;
type Model = { limit?: unknown; contextWindow?: number; max_prompt_tokens?: number | null };
interface Descriptor {
  paths: readonly [ProviderPath, ...ProviderPath[]];
  modelPath?: readonly string[];
  rows: (models: unknown) => Model[];
  missingLimit?: (model: Model) => boolean;
}

const provider = ["provider", OPENCODE_PROVIDER_ID] as const;
const providers = ["providers", OPENCODE_PROVIDER_ID] as const;
const catalog = ["catalog", ...providers] as const;
const appModels = ["provider_models", OPENCODE_PROVIDER_ID] as const;
const instances = ["providerInstances", OPENCODE_PROVIDER_ID] as const;
const keyed = (models: unknown) => Object.values((models ?? {}) as Record<string, Model>);
const list = (models: unknown) => (models ?? []) as Model[];
const missingContext = (model: Model) => model.contextWindow === undefined;
const limits = { rows: keyed, missingLimit: (model: Model) => !model.limit };

const descriptors = {
  opencode: { paths: [provider, providers], ...limits },
  kilo: { paths: [provider], ...limits },
  mcode: { paths: [["custom_provider", OPENCODE_PROVIDER_ID]], ...limits },
  omp: { paths: [providers], rows: list, missingLimit: missingContext },
  dsh: { paths: [["llm-pi-ai", ...providers]], rows: list, missingLimit: missingContext },
  qoder: { paths: [providers], rows: list },
  t3code: { paths: [instances], modelPath: [...instances, "config", "customModels"], rows: list },
  cline: {
    paths: [["settings", ...providers], catalog], modelPath: [...catalog, "models"], rows: keyed, missingLimit: missingContext,
  },
  "github-copilot-app": {
    paths: [["model_providers", OPENCODE_PROVIDER_ID], appModels], modelPath: appModels,
    rows: keyed, missingLimit: model => model.max_prompt_tokens === null,
  },
} satisfies Partial<Record<ExportClientId, Descriptor>>;

export function providerExport(clientId: keyof typeof descriptors, build: ExportClientSpec["build"]): ProviderExport {
  const { paths, modelPath = [...paths[0], "models"], rows, missingLimit }: Descriptor = descriptors[clientId];
  return {
    summarize(document) {
      const models = rows(readPath(document, modelPath));
      return { modelCount: models.length, modelsWithoutLimits: missingLimit ? models.filter(missingLimit).length : 0 };
    },
    buildContribution(ctx) {
      const document = build(ctx);
      return { clientId, fragments: paths.map(path => ({ path: [...path], value: readPath(document, path) })) };
    },
  };
}
