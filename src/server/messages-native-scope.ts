import { ADVISOR_SERVER_TOOL_NAME, planAnthropicServerTools } from "../adapters/anthropic/advisor-tool";
import { activeMessagesTools } from "../claude/active-tools";
import type { OcxProviderConfig } from "../types";
import { clientFacingModelLabel } from "../lib/error-destination";
import {
  AdmissionModelDeniedError, destinationAllowedByScope, type AdmissionModelScope,
} from "./admission-model-scope";

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => value !== null && typeof value === "object" && !Array.isArray(value);
const isAdvisor = (tool: Rec): boolean => typeof tool.type === "string" && /^advisor_\d{8}$/.test(tool.type);

/** Only executable declarations are policy inputs; schemas, arguments and results stay opaque. */
export function nativeMessagesToolScopeDenial(
  scope: AdmissionModelScope | undefined,
  providerName: string,
  requestedModel: string,
  body: Readonly<Rec>,
): AdmissionModelDeniedError | undefined {
  if (!scope) return undefined;
  for (const part of scope.allOf ?? []) {
    const denial = nativeMessagesToolScopeDenial(part, providerName, requestedModel, body);
    if (denial) return denial;
  }
  // Without a model list or an exhausted budget, no Advisor model can fall outside this scope.
  if (scope.models.length === 0 && !scope.excluded?.length) return undefined;
  for (const tool of activeMessagesTools(body)) {
    if (!isAdvisor(tool)) continue;
    const modelId = typeof tool.model === "string" && tool.model.trim() ? tool.model : undefined;
    if (!destinationAllowedByScope(scope, { providerName, modelId })) {
      return new AdmissionModelDeniedError(clientFacingModelLabel(requestedModel), { providerName, modelId }, scope);
    }
  }
  return undefined;
}

export function scopedAnthropicServerTools(
  scope: AdmissionModelScope | undefined,
  route: { providerName: string; modelId: string },
  tools: readonly Rec[] | undefined,
): readonly Rec[] | undefined {
  return tools?.filter(tool => !nativeMessagesToolScopeDenial(scope, route.providerName, route.modelId, { tools: [tool] }));
}

export function admitsHostedAdvisor(
  provider: OcxProviderConfig,
  scopedTools: readonly Rec[] | undefined,
  functionTools: readonly { name: string }[] | undefined,
): boolean {
  return planAnthropicServerTools(provider, scopedTools, undefined, new Set(functionTools?.map(tool => tool.name)), false)
    .declared.some(tool => tool.name === ADVISOR_SERVER_TOOL_NAME);
}
