import { resolveAgyDelegationConfig } from "../agy-delegation/config";
import type { AgyDelegationExecutionMode } from "../agy-delegation/types";
import type { OcxComboDefaultEffort, OcxConfig, OcxUsage } from "../types";
import type { NormalizedComboTarget } from "../combos/types";
import type { RouteResult } from "../router";
import type { DataPlaneAdmission } from "../server/auth-cors";
import type { SingleUseDispatchPermit } from "../lib/request-execution-budget";
import type { TransientSendBudget } from "../lib/upstream-retry";
import type { ComboAgyLaneEntry } from "./combo-agy-session-registry";
import type { AgyDelegationSessionPool } from "./agy-session-pool";
import type { ComboAgySwitchBoundaryKind } from "./combo-agy-handoff";

export interface ExecuteComboAgyDelegationParams {
  req: Request;
  body: unknown;
  comboId: string;
  config: OcxConfig;
  target: Pick<NormalizedComboTarget, "provider" | "model">;
  targetRoute: Pick<RouteResult, "providerName" | "modelId">;
  responseModel: string;
  lane: string | undefined;
  ownerPrincipal: string;
  admission?: DataPlaneAdmission;
  effort?: OcxComboDefaultEffort | null;
  abortSignal?: AbortSignal;
  activeSession?: ComboAgyLaneEntry;
  replacing?: ComboAgyLaneEntry;
  pool?: AgyDelegationSessionPool;
  configDir?: string;
  platform?: NodeJS.Platform;
  onSuccess?: (info: { model: string; usage?: OcxUsage; responseId: string; sessionId?: string }) => void;
  sendRefusal?: () => Response | undefined;
  allowLocalPolicyFallback?: boolean;
  dispatchPermit?: SingleUseDispatchPermit;
  sendBudget?: TransientSendBudget;
  onPrompt?: () => void;
  onFirstOutput?: () => void;
  replayOwnerKey?: string | null;
  replayConnectionScope?: import("../responses/state/connection-scope").ConnectionReplayScope;
  clientThreadId?: string;
  retainResponseState?: boolean;
}

export type ComboAgyDelegationOutcome =
  | { ok: true; incomplete?: boolean; response: Response; responseId: string; sessionId?: string; usage?: OcxUsage; boundaryKind: ComboAgySwitchBoundaryKind }
  | { ok: false; retryable: boolean; status: number; errorCode: string; response: Response };


export interface WorkspaceAuthResult {
  ok: true;
  workspacePath: string;
  executionMode: AgyDelegationExecutionMode;
  resolvedDelegationConfig: ReturnType<typeof resolveAgyDelegationConfig>;
}
