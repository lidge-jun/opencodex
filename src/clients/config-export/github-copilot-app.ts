import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { isLoopbackHostname, shouldInjectApiAuthHeader } from "../../codex/loopback-target";
import type { ExportContext, ManagedContribution } from "./contracts";
import { authoritativeContextWindow, exportModelLabel, normalizeExportModels } from "./model-metadata";

export const COPILOT_APP_PROVIDER_ID = "176bd663-b67e-4015-9d0f-c7d5037ee381";
export const COPILOT_APP_PROVIDER_NAME = "opencodex";

export function githubCopilotAppConfigPath(home = homedir()): string {
  return join(home, ".copilot", "data.db");
}

export interface CopilotAppProvider {
  /** Present only in the private SQLite projection, not the reference export. */
  id?: string;
  name: string;
  type: "custom";
  account_id: null;
  settings_json: string;
}

export interface CopilotAppModel {
  id: string;
  wire_model: string | null;
  display_name: string;
  max_prompt_tokens: number | null;
  max_output_tokens: number | null;
  wire_api_override: "responses" | "completions" | null;
  supported_reasoning_efforts: string | null;
  supports_vision: 0 | 1;
}

export interface CopilotAppDocument {
  model_providers?: { opencodex: CopilotAppProvider };
  provider_models?: { opencodex: Record<string, CopilotAppModel> };
}

const EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

function modelRowId(selector: string): string {
  // Keep the row identity stable across refresh, disable/undo and reinstall.
  const hex = createHash("sha256").update(`${COPILOT_APP_PROVIDER_ID}:${selector}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function eligibleModels(ctx: ExportContext) {
  return normalizeExportModels(ctx.models.filter(model =>
    model.provider.toLowerCase() !== "github-copilot" && !model.namespaced.toLowerCase().startsWith("github-copilot/")));
}

function githubCopilotAppDocument(ctx: ExportContext, preserveActive = false): CopilotAppDocument {
  const current = preserveActive && ctx.document && typeof ctx.document === "object"
    ? ctx.document as CopilotAppDocument : undefined;
  const rows: Record<string, CopilotAppModel> = {};
  for (const model of eligibleModels(ctx)) {
    const context = authoritativeContextWindow(model.contextWindow);
    const input = authoritativeContextWindow(model.maxInputTokens);
    const output = authoritativeContextWindow(model.maxTokens);
    const remaining = context !== undefined && output !== undefined && context > output ? context - output : undefined;
    const prompt = input === undefined || remaining === undefined ? input ?? remaining : Math.min(input, remaining);
    const efforts = model.reasoningEfforts?.filter(effort => EFFORTS.has(effort));
    rows[model.namespaced] = {
      id: modelRowId(model.namespaced),
      wire_model: model.namespaced,
      display_name: exportModelLabel(model),
      max_prompt_tokens: prompt ?? null,
      max_output_tokens: output ?? null,
      wire_api_override: null,
      supported_reasoning_efforts: efforts === undefined ? null : JSON.stringify([...new Set(efforts)]),
      supports_vision: model.inputModalities?.includes("image") ? 1 : 0,
    };
  }
  if (ctx.activeSessionModels && current) {
    const existing = current.provider_models?.opencodex;
    if (existing) {
      for (const modelId of ctx.activeSessionModels) {
        if (typeof modelId !== "string" || Object.hasOwn(rows, modelId) || !Object.hasOwn(existing, modelId)) continue;
        const kept = existing[modelId]!;
        rows[modelId] = { ...kept, wire_model: kept.wire_model ?? modelId };
      }
    }
  }
  const ordered = Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return {
    model_providers: { opencodex: {
      ...(preserveActive ? {
        id: current?.model_providers?.opencodex?.id ?? COPILOT_APP_PROVIDER_ID,
      } : {}),
      name: COPILOT_APP_PROVIDER_NAME,
      type: "custom",
      account_id: null,
      settings_json: JSON.stringify({ baseUrl: ctx.baseUrl, wireApi: "responses", authKind: "none", headersJson: "{}" }),
    } },
    provider_models: { opencodex: ordered },
  };
}

export function buildGithubCopilotAppClientConfig(ctx: ExportContext): CopilotAppDocument {
  if (shouldInjectApiAuthHeader(ctx.config) || !isLoopbackHostname(new URL(ctx.baseUrl).hostname)) {
    throw new Error("GitHub Copilot Desktop App requires an unauthenticated loopback listener.");
  }
  return githubCopilotAppDocument(ctx);
}

export function summarizeGithubCopilotApp(document: unknown) {
  const models = Object.values((document as CopilotAppDocument | undefined)?.provider_models?.opencodex ?? {});
  return { modelCount: models.length, modelsWithoutLimits: models.filter(model => model.max_prompt_tokens === null).length };
}

export function githubCopilotAppApplyRefusal(ctx: ExportContext): string | null {
  return eligibleModels(ctx).length === 0 ? "GitHub Copilot Desktop App has no eligible models in the selected OpenCodex catalog." : null;
}

export function buildGithubCopilotAppContribution(ctx: ExportContext): ManagedContribution {
  const doc = githubCopilotAppDocument(ctx, true);
  return {
    clientId: "github-copilot-app",
    fragments: [
      { path: ["model_providers", "opencodex"], value: doc.model_providers!.opencodex },
      { path: ["provider_models", "opencodex"], value: doc.provider_models!.opencodex },
    ],
  };
}
