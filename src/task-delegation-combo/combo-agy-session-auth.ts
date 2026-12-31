import { validateAuthorizedWorkspace } from "../agy-delegation/workspace";
import { getConfigDir } from "../config/paths";
import { extractRequestedWorkspaceCwd } from "./combo-agy-handoff";
import type { OcxConfig } from "../types";
import { isExecutionMode, isExecutionModeAllowed, resolveAgyDelegationConfig } from "../agy-delegation/config";
import type { ComboAgyActiveSessionHint } from "./combo-agy-handoff";
import type { WorkspaceAuthResult } from "./combo-agy-contract";
import { errorResponse } from "./combo-agy-response";

function authorizeComboAgySession({ requested, resolvedDelegationConfig, activeSession, ownerPrincipal, platform, workspacePath }: {
  requested: { executionMode?: string };
  resolvedDelegationConfig: ReturnType<typeof resolveAgyDelegationConfig>;
  activeSession?: ComboAgyActiveSessionHint;
  ownerPrincipal: string;
  platform?: NodeJS.Platform;
  workspacePath: string;
}): WorkspaceAuthResult | { ok: false; code: string; response: Response } {
  const executionMode = requested.executionMode ?? activeSession?.executionMode ?? resolvedDelegationConfig.executionMode;
  if (!isExecutionMode(executionMode)) {
    return {
      ok: false,
      code: "agy_execution_mode_denied",
      response: errorResponse(
        403,
        "permission_error",
        "agy_execution_mode_denied",
        `Invalid executionMode "${executionMode}" for Antigravity task delegation.`,
      ),
    };
  }
  if (!isExecutionModeAllowed(executionMode, resolvedDelegationConfig.executionMode)) {
    return {
      ok: false,
      code: "agy_execution_mode_denied",
      response: errorResponse(
        403,
        "permission_error",
        "agy_execution_mode_denied",
        `Requested executionMode "${executionMode}" exceeds the configured ceiling "${resolvedDelegationConfig.executionMode}".`,
      ),
    };
  }

  if (activeSession) {
    if (activeSession.ownerPrincipal !== ownerPrincipal) {
      return {
        ok: false,
        code: "agy_session_owner_mismatch",
        response: errorResponse(
          403,
          "permission_error",
          "agy_session_owner_mismatch",
          "The active Antigravity session belongs to a different principal and cannot be reused.",
        ),
      };
    }
    const compare = (value: string) => (platform ?? process.platform) === "win32" ? value.toLowerCase() : value;
    if (compare(activeSession.workspacePath) !== compare(workspacePath)) {
      return {
        ok: false,
        code: "agy_session_workspace_mismatch",
        response: errorResponse(
          403,
          "permission_error",
          "agy_session_workspace_mismatch",
          "The requested workspace does not match the active Antigravity session's bound workspace.",
        ),
      };
    }
  }

  return {
    ok: true,
    workspacePath: workspacePath,
    executionMode,
    resolvedDelegationConfig,
  };
}

interface WorkspaceAuthFailure {
  ok: false;
  code: string;
  response: Response;
}

export async function authorizeComboAgyWorkspaceAndSession(params: {
  config: OcxConfig;
  body: unknown;
  headers: Headers;
  ownerPrincipal: string;
  activeSession?: ComboAgyActiveSessionHint;
  configDir?: string;
  platform?: NodeJS.Platform;
}): Promise<WorkspaceAuthResult | WorkspaceAuthFailure> {
  const resolvedDelegationConfig = resolveAgyDelegationConfig(params.config.agyDelegation);
  if (!resolvedDelegationConfig.enabled) {
    return {
      ok: false,
      code: "agy_delegation_disabled",
      response: errorResponse(
        403,
        "permission_error",
        "agy_delegation_disabled",
        "Antigravity task delegation is disabled. Enable `agyDelegation.enabled` and configure `allowedWorkspaces` to run AGY combo targets.",
      ),
    };
  }

  const requested = extractRequestedWorkspaceCwd(params.body, params.headers);
  if (!requested.cwd) {
    return {
      ok: false,
      code: "agy_workspace_required",
      response: errorResponse(
        403,
        "permission_error",
        "agy_workspace_required",
        "A valid workspace `cwd` inside `agyDelegation.allowedWorkspaces` is required to delegate to Antigravity.",
      ),
    };
  }

  const validated = await validateAuthorizedWorkspace(requested.cwd, resolvedDelegationConfig.allowedWorkspaces, {
    configDir: params.configDir ?? getConfigDir(),
    platform: params.platform,
  });
  if (!validated.ok) {
    return {
      ok: false,
      code: validated.code,
      response: errorResponse(403, "permission_error", validated.code, validated.message),
    };
  }

  return authorizeComboAgySession({ requested, resolvedDelegationConfig, activeSession: params.activeSession, ownerPrincipal: params.ownerPrincipal, platform: params.platform, workspacePath: validated.workspacePath });
}
