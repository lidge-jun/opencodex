import { CodexCliSelectionMutationBusyError } from "../../codex/cli-update-selection-gate";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { jsonResponse } from "../auth-cors";
import { dispatchManagementRoute } from "./route-dispatcher";
import type { ManagementContext } from "./context";
import { handleRouteFamily as handleAgentCodex } from "./agent-codex-routes";
import { handleRouteFamily as handleAgentInjection } from "./agent-injection-routes";
import { handleRouteFamily as handleAgentEffort } from "./agent-effort-routes";
import { handleRouteFamily as handleAgentSubagent } from "./agent-subagent-routes";
import { handleRouteFamily as handleAgentGrok } from "./agent-grok-routes";
import { handleRouteFamily as handleAgentDesktop } from "./agent-desktop-routes";
import { handleRouteFamily as handleAgentClaudeCode } from "./agent-claude-code-routes";
import { grokApplyTestApi, grokApplyFlightSnapshot } from "./agent-settings-routes-support";

export const GROK_APPLY_TERMINAL_MS = grokApplyTestApi.terminalMs;
export { grokApplyFlightSnapshot };
export function runGrokApplyFlightForTests(): Promise<unknown> { return grokApplyTestApi.run(); }
export function setGrokApplyFlightTestHooks(hooks: Parameters<typeof grokApplyTestApi.set>[0]): void { grokApplyTestApi.set(hooks); }

const routes = [handleAgentCodex, handleAgentInjection, handleAgentEffort, handleAgentSubagent, handleAgentGrok, handleAgentDesktop, handleAgentClaudeCode] as const;

export async function handleAgentSettingsRoutes(ctx: ManagementContext): Promise<Response | null> {
  try {
    return await dispatchManagementRoute(ctx, [
      { method: "*", path: /^\/api\/(?:v2|codex-auth\/features\/default-mode-request-user-input)$/, handle: routeCtx => routes[0](routeCtx) },
      { method: "*", path: /^\/api\/injection-model(?:\/suggest)?$/, handle: routes[1] },
      { method: "*", path: /^\/api\/effort-caps$/, handle: routes[2] },
      { method: "*", path: /^\/api\/subagent-model(?:s|-fallback)/, handle: routes[3] },
      { method: "*", path: /^\/api\/grok/, handle: routes[4] },
      { method: "*", path: /^\/api\/claude-desktop/, handle: routes[5] },
      { method: "*", path: /^\/api\/claude-code/, handle: routes[6] },
    ]);
  } catch (error) {
    if (error instanceof CodexCliSelectionMutationBusyError) return jsonResponse({ error: error.message, retryable: true }, 503);
    if (!(error instanceof WindowsSecretAclSettleTimeoutError)) throw error;
    return jsonResponse({ error: "Could not save settings", code: "write_failed", diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
  }
}
