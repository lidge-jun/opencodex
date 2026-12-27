/**
 * The providers a kill switch can make unavailable.
 *
 * A disabled provider answers with a refusal that no combo, routing profile or subagent fallback may
 * replace, because the next candidate can be a paid route the user did not choose. Its models stay in
 * the catalog for the same reason: a client that saved one gets the refusal and not another model.
 */
import type { ProviderAdapter } from "../adapters/base";
import { featureDisabled, type FeatureId } from "./kill-switches";

const FEATURE_OF_ADAPTER = {
  "codex-app-server": { feature: "codex-app-server", label: "Codex (App Server)" },
  "claude-cli": { feature: "claude-cli-sdk", label: "Claude Code CLI" },
  "grok-acp": { feature: "grok-acp", label: "Grok Build (ACP)" },
} as const satisfies Record<string, { feature: FeatureId; label: string }>;
type SwitchedAdapter = keyof typeof FEATURE_OF_ADAPTER;

const isSwitched = (adapterId: string): adapterId is SwitchedAdapter => Object.hasOwn(FEATURE_OF_ADAPTER, adapterId);

export const disabledProviderMessage = (adapterId: SwitchedAdapter): string =>
  `${FEATURE_OF_ADAPTER[adapterId].label} is turned off by its OpenCodex kill switch. No other provider was used. Run "ocx safety status" on the OpenCodex host to see what turned it off.`;

/** Every sentence a refusal can carry. Chat and Messages clients get only fixed proxy text (src/lib/client-error-body.ts). */
export const DISABLED_PROVIDER_MESSAGES: readonly string[] = Object.keys(FEATURE_OF_ADAPTER).filter(isSwitched).map(disabledProviderMessage);

export const FEATURE_DISABLED_CODE = "feature_disabled";

export interface DisabledProviderRefusal {
  /** 403, because clients retry a 5xx and the answer cannot change until someone turns the provider on. */
  status: 403;
  errorType: "permission_error";
  code: typeof FEATURE_DISABLED_CODE;
  message: string;
  retryable: false;
}

export function disabledProviderRefusal(adapterId: string): DisabledProviderRefusal | undefined {
  if (!isSwitched(adapterId) || !featureDisabled(FEATURE_OF_ADAPTER[adapterId].feature)) return undefined;
  return {
    status: 403, errorType: "permission_error", code: FEATURE_DISABLED_CODE, retryable: false, message: disabledProviderMessage(adapterId),
  };
}

/**
 * The refusal in an error body the proxy wrote itself, or undefined. The caller has to know that the proxy wrote it.
 * Matching the fixed sentence keeps any other text out of the refusal built from it.
 */
export function disabledProviderRefusalInBody(text: string): DisabledProviderRefusal | undefined {
  try {
    const { error } = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
    if (error?.code !== FEATURE_DISABLED_CODE) return undefined;
    const message = DISABLED_PROVIDER_MESSAGES.find(known => known === error.message);
    return message === undefined ? undefined
      : { status: 403, errorType: "permission_error", code: FEATURE_DISABLED_CODE, retryable: false, message };
  } catch {
    return undefined;
  }
}

/** A decision the proxy asked a disabled provider for. The turn ends here: without the decision, any target is a guess. */
export class DisabledProviderError extends Error {
  constructor(readonly refusal: DisabledProviderRefusal) {
    super(refusal.message);
    this.name = "DisabledProviderError";
  }
}

/** Refuse at the adapter too, so a caller that skips the pipeline preflight cannot start the provider. */
export function withProviderKillSwitch<T extends ProviderAdapter>(adapter: T, adapterId: string): T {
  const runTurn = isSwitched(adapterId) ? adapter.runTurn?.bind(adapter) : undefined;
  if (runTurn) {
    adapter.runTurn = async (parsed, incoming, emit) => {
      const refusal = disabledProviderRefusal(adapterId);
      if (refusal) emit({ type: "error", ...refusal });
      else await runTurn(parsed, incoming, emit);
    };
  }
  return adapter;
}
