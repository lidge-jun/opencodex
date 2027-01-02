import { homedir } from "node:os";
import { join } from "node:path";
import { isLoopbackHostname, shouldInjectApiAuthHeader } from "../../codex/loopback-target";
import { parseSegment } from "../../integrations/merge";
import { absoluteClientPath } from "../client-path";
import type { ExportContext, ExportModel, ManagedContribution, OpencodeLaunchEnv } from "./contracts";
import { LOOPBACK_API_KEY_PLACEHOLDER, OPENCODE_PROVIDER_ID } from "./constants";
import { authoritativeContextWindow, copilotTokenLimits, normalizeExportModels } from "./model-metadata";

/**
 * GitHub Copilot CLI reads custom providers from `providers.json` under `COPILOT_HOME` (default
 * `~/.copilot`), and `COPILOT_PROVIDERS_CONFIG` names the file outright when set.
 */
export function githubCopilotHomeDir(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  const override = env.COPILOT_HOME?.trim();
  if (!override) return join(home, ".copilot");
  return absoluteClientPath(override, home, "COPILOT_HOME");
}

export function githubCopilotConfigPath(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  const override = env.COPILOT_PROVIDERS_CONFIG?.trim();
  if (override) return absoluteClientPath(override, home, "COPILOT_PROVIDERS_CONFIG");
  return join(githubCopilotHomeDir(env, home), "providers.json");
}

/** One `providers[]` entry: an OpenAI-compatible endpoint the CLI dials itself. */
export interface GithubCopilotProvider {
  name: typeof OPENCODE_PROVIDER_ID;
  type: "openai";
  baseUrl: string;
  apiKey: string;
}

/** One `models[]` entry. `wireModel` is the selector the proxy resolves. */
export interface GithubCopilotModel {
  id: string;
  provider: typeof OPENCODE_PROVIDER_ID;
  wireModel: string;
  maxContextWindowTokens?: number;
  maxPromptTokens?: number;
  maxOutputTokens?: number;
  capabilities?: { supports: { vision: boolean } };
}

/** The two arrays opencodex owns inside Copilot's `providers.json`. */
export interface GithubCopilotGeneratedConfig {
  providers: GithubCopilotProvider[];
  models: GithubCopilotModel[];
}

/**
 * One provider named `opencodex` plus one model row per normalized export model. `apiKey` is the
 * non-secret loopback placeholder. Copilot stores the value as plain text and never expands `$ENV`
 * references, so there is no safe place for a real credential and the export refuses any listener
 * that needs one.
 */
function githubCopilotDocument(ctx: ExportContext): GithubCopilotGeneratedConfig {
  const provider: GithubCopilotProvider = {
    name: OPENCODE_PROVIDER_ID,
    type: "openai",
    baseUrl: ctx.baseUrl,
    apiKey: LOOPBACK_API_KEY_PLACEHOLDER,
  };
  return {
    providers: [provider],
    models: normalizeExportModels(ctx.models).map(model => githubCopilotModel(model)),
  };
}

function githubCopilotModel(model: ExportModel): GithubCopilotModel {
  const context = authoritativeContextWindow(model.contextWindow);
  const { prompt: maxPromptTokens, output } = copilotTokenLimits(model, context);
  return {
    id: model.namespaced,
    provider: OPENCODE_PROVIDER_ID,
    wireModel: model.namespaced,
    ...(context ? { maxContextWindowTokens: context } : {}),
    ...(maxPromptTokens ? { maxPromptTokens } : {}),
    ...(output ? { maxOutputTokens: output } : {}),
    ...(model.inputModalities?.length ? { capabilities: { supports: { vision: model.inputModalities.includes("image") } } } : {}),
  };
}

/** The managed selector for a model row, or null when the id cannot be spelled as one. */
function githubCopilotModelSelector(id: string): string | null {
  const selector = `[id=${id}]`;
  try {
    const parsed = parseSegment(selector);
    return parsed.kind === "select" && parsed.criteria.length === 1 && parsed.criteria[0]?.value === id ? selector : null;
  } catch {
    return null;
  }
}

/** Refuses any listener that needs an admission header: Copilot would send only the placeholder. */
export function buildGithubCopilotClientConfig(ctx: ExportContext): GithubCopilotGeneratedConfig {
  if (shouldInjectApiAuthHeader(ctx.config) || !isLoopbackHostname(new URL(ctx.baseUrl).hostname)) {
    throw new Error("GitHub Copilot's placeholder API key requires a loopback-only listener.");
  }
  return githubCopilotDocument(ctx);
}

export function summarizeGithubCopilot(document: unknown): { modelCount: number; modelsWithoutLimits: number } {
  const models = (document as GithubCopilotGeneratedConfig | undefined)?.models ?? [];
  const owned = models.filter(model => model?.provider === OPENCODE_PROVIDER_ID);
  return { modelCount: owned.length, modelsWithoutLimits: owned.filter(model => !model.maxPromptTokens && !model.maxContextWindowTokens).length };
}

/** Refuse apply and refresh while a model id cannot be named by exactly one selector. */
export function githubCopilotApplyRefusal(ctx: ExportContext): string | null {
  const models = normalizeExportModels(ctx.models);
  if (models.length === 0) return "GitHub Copilot has no models in the selected OpenCodex catalog.";
  const ids = models.map(model => githubCopilotModel(model).id);
  if (ids.some(id => githubCopilotModelSelector(id) === null) || new Set(ids).size !== ids.length) {
    return "A GitHub Copilot model ID cannot be represented by a managed array selector.";
  }
  return null;
}

export function buildGithubCopilotContribution(ctx: ExportContext): ManagedContribution {
  // The writer gates admission before applying. Classification and disable must
  // still work after the operator changes the proxy to a non-loopback bind.
  const doc = githubCopilotDocument(ctx);
  return {
    clientId: "github-copilot",
    fragments: [
      { path: ["providers", `[name=${OPENCODE_PROVIDER_ID}]`], value: doc.providers[0] },
      ...doc.models.map(model => ({ path: ["models", `[id=${model.id}]`], value: model })),
    ],
  };
}
