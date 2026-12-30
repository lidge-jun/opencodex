// Command Code config export.
import type { ExportContext, ManagedContribution } from "./contracts";
import { normalizeExportModels, authoritativeContextWindow, singleFragment } from "./model-metadata";
import { OPENCODE_PROVIDER_ID, LOOPBACK_API_KEY_PLACEHOLDER } from "./constants";
import { sanitizeCodexReasoningEfforts } from "../../reasoning-effort";

export interface CommandCodeModelEntry {
  reasoningEfforts?: string[];
  contextWindow?: number;
}

export interface CommandCodeProviderBlock {
  name: "OpenCodex";
  api: "openai-completions";
  baseURL: string;
  apiKey: string | boolean;
  models: Record<string, CommandCodeModelEntry>;
}

export interface CommandCodeGeneratedConfig {
  provider: Record<string, CommandCodeProviderBlock>;
  /** The root a pre-existing target already uses; see {@link commandCodeProviderRoot}. */
  providers?: Record<string, CommandCodeProviderBlock>;
}

/** LOSSY spelling-collision key for a routed selector — not model identity. */
function canonicalSpellingOf(namespaced: string): string {
  const slash = namespaced.indexOf("/");
  if (slash <= 0) return namespaced;
  return namespaced.slice(0, slash) + "/" + namespaced.slice(slash + 1).replaceAll("/", "-");
}

export function buildCommandCodeClientConfig(ctx: ExportContext): CommandCodeGeneratedConfig {
  const models: Record<string, CommandCodeModelEntry> = {};
  // Fold interchangeable spellings of one model onto a single key. The first
  // occurrence wins per provider+id identity; distinct model ids that happen to
  // share a lossy spelling collision must both remain addressable.
  const emittedIdentitiesByCollision = new Map<string, Set<string>>();
  for (const model of normalizeExportModels(ctx.models)) {
    const emittedKey = model.namespaced;
    const collisionKey = canonicalSpellingOf(model.namespaced);
    const identity = `${model.provider}\u0000${model.id}`;
    const identities = emittedIdentitiesByCollision.get(collisionKey) ?? new Set<string>();
    if (identities.has(identity)) continue;
    identities.add(identity);
    emittedIdentitiesByCollision.set(collisionKey, identities);
    const entry: CommandCodeModelEntry = {};
    const context = authoritativeContextWindow(model.contextWindow);
    if (context !== undefined) {
      entry.contextWindow = context;
    }
    const efforts = sanitizeCodexReasoningEfforts(model.reasoningEfforts)
      ?.filter(effort => ["low", "medium", "high", "xhigh", "max"].includes(effort));
    if (efforts && efforts.length > 0) {
      entry.reasoningEfforts = efforts;
    }
    models[emittedKey] = entry;
  }
  return {
    provider: {
      [OPENCODE_PROVIDER_ID]: {
        name: "OpenCodex",
        api: "openai-completions",
        baseURL: ctx.baseUrl.replace(/\/v1\/?$/, "") + "/v1",
        apiKey: false,
        models,
      },
    },
  };
}

/** The root key Command Code actually reads: `provider`, else `providers`. */
export function commandCodeProviderRoot(document: unknown): "provider" | "providers" {
  const doc = document as { provider?: unknown; providers?: unknown } | null | undefined;
  if (doc?.provider !== undefined && doc?.provider !== null) return "provider";
  if (doc?.providers !== undefined && doc?.providers !== null) return "providers";
  // Nothing established yet: the singular root is the one this exporter writes.
  return "provider";
}

export function summarizeCommandCode(document: unknown): { modelCount: number; modelsWithoutLimits: number } {
  const doc = document as CommandCodeGeneratedConfig | undefined;
  const root = commandCodeProviderRoot(document);
  const models = Object.values(doc?.[root]?.[OPENCODE_PROVIDER_ID]?.models ?? {}) as CommandCodeModelEntry[];
  return { modelCount: models.length, modelsWithoutLimits: models.filter(model => model.contextWindow === undefined).length };
}

/** The provider block, written under whichever root the target document already uses. */
export function buildCommandCodeContribution(ctx: ExportContext): ManagedContribution {
  const doc = buildCommandCodeClientConfig(ctx);
  const root = commandCodeProviderRoot(ctx.document);
  return singleFragment("commandcode", [root, OPENCODE_PROVIDER_ID], doc.provider[OPENCODE_PROVIDER_ID]);
}
