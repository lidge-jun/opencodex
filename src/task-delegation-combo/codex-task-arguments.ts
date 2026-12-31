import type { OcxConfig } from "../types";
import { qualifyProviderModel } from "../server/responses/gpt-compaction-routing";
import { standaloneCodexRoutingTarget, usesProviderTable, validateCodexRoutingTarget } from "../codex/inject/routing-target";
import type { OcxTaskDelegationGptTarget, TaskDelegationComboRequest } from "./types";

/** Build the task prompt forwarded to `codex exec`, preserving constraints and acceptance criteria. */
function buildCodexTaskPrompt(request: TaskDelegationComboRequest): string {
  const sections: string[] = [request.task];
  if (request.constraints?.length) {
    sections.push("", "## Constraints", ...request.constraints.map(item => `- ${item}`));
  }
  if (request.acceptanceCriteria?.length) {
    sections.push("", "## Acceptance Criteria", ...request.acceptanceCriteria.map(item => `- ${item}`));
  }
  return sections.join("\n");
}

/**
 * Map a delegation request onto official `codex exec` arguments.
 * Fails closed before spawn when an unsupported execution mode is requested.
 */
export function buildCodexExecArgs(
  target: OcxTaskDelegationGptTarget,
  request: TaskDelegationComboRequest,
  config?: OcxConfig,
  routingEndpoint?: ReturnType<typeof standaloneCodexRoutingTarget>,
): { ok: true; args: string[] } | { ok: false; message: string } {
  let sandboxMode: "read-only" | "workspace-write";
  if (request.mode === undefined || request.mode === "default" || request.mode === "plan") {
    sandboxMode = "read-only";
  } else if (request.mode === "accept-edits" || request.mode === "auto") {
    sandboxMode = "workspace-write";
  } else {
    return {
      ok: false,
      message: `Unsupported execution mode "${String(request.mode)}" for local codex exec GPT target.`,
    };
  }
  const qualifiedModel = qualifyProviderModel(target.provider, target.model);
  // A qualified selector only has meaning at the proxy that admitted this task.
  const routing: string[] = [];
  if (config) {
    const endpoint = validateCodexRoutingTarget(routingEndpoint ?? standaloneCodexRoutingTarget(config.port, config));
    const url = JSON.stringify(endpoint.baseUrl);
    if (usesProviderTable(endpoint)) {
      const auth = endpoint.requiresAdmissionToken ? `, env_key = "${endpoint.tokenEnv}"` : "";
      routing.push("-c", 'model_provider="opencodex"', "-c",
        `model_providers.opencodex={ name = "OpenCodex", base_url = ${url}, wire_api = "responses", requires_openai_auth = ${!endpoint.desktopAuthless}${auth} }`);
    } else {
      routing.push("-c", 'model_provider="openai"', "-c", `openai_base_url=${url}`);
    }
  }
  return {
    ok: true,
    args: [
      "exec",
      "--json",
      "--sandbox",
      sandboxMode,
      "--model",
      qualifiedModel,
      ...routing,
      ...(target.reasoningEffort ? ["-c", `model_reasoning_effort=${target.reasoningEffort}`] : []),
      "--",
      buildCodexTaskPrompt(request),
    ],
  };
}
