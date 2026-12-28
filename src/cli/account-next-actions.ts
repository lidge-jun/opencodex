import { isAnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { AccountRow, AccountType } from "./account-api";
import type { OAuthHealthLabel } from "../oauth/health";
import type { PoolCircuitState } from "../providers/account-pool/unified-pool-contract";

/** Older proxies omit this display-only field. Never infer a closed circuit from missing evidence. */
export function projectCircuitState(value: unknown): { circuitState?: PoolCircuitState } {
  return value === "closed" || value === "open" || value === "half-open" ? { circuitState: value } : {};
}

/** Use pool evidence only within its provider and family. Paused rows can have inline evidence only. */
export function projectListPool(provider: string, type: AccountType, rows: AccountRow[], value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const pool = value as Record<string, unknown>;
  const kind = type === "oauth" ? (isAnthropicInstanceId(provider) ? "anthropic" : "generic") : type;
  const { circuitState } = projectCircuitState(pool.circuitState);
  const states = pool.accountCircuitStates;
  if (pool.provider !== provider || pool.kind !== kind || !circuitState
    || !states || typeof states !== "object" || Array.isArray(states)) return;
  const entries: [string, PoolCircuitState][] = [];
  const seen = new Set<string>();
  for (const { id } of rows) {
    if (seen.has(id)) return;
    seen.add(id);
    if (!Object.hasOwn(states, id)) continue;
    const state = projectCircuitState((states as Record<string, unknown>)[id]).circuitState;
    if (!state) return;
    entries.push([id, state]);
  }
  const accountCircuitStates = Object.fromEntries(entries);
  for (const row of rows) {
    if (Object.hasOwn(accountCircuitStates, row.id)) row.circuitState = accountCircuitStates[row.id];
  }
  return { provider, kind, circuitState, accountCircuitStates };
}

const HEALTH_LABELS: readonly OAuthHealthLabel[] = [
  "Healthy", "Rate limited", "Quota limited", "Reauthentication required",
  "Verification required", "Account suspended", "Refresh failed", "Metadata mismatch", "Credential conflict", "Validation pending",
];

// Commands are hints, never executed. Admit only bounded, shell-safe selectors;
// arbitrary server summaries/actions may contain credentials or terminal controls.
function commandSelector(value: string): string | undefined {
  return /^[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,199}$/.test(value) ? value : undefined;
}

/** Account label for recovery lines; ids that fail the selector allowlist are never echoed. */
export function recoveryAccountLabel(id: string, display: string): string {
  return commandSelector(id) ? display : "<unprintable id>";
}

export function emptyAccountNextAction(provider?: string, type?: AccountType): string {
  const name = provider && commandSelector(provider);
  if (!name) return "Next: ocx account login <provider> (see ocx help account login)";
  return type === "api-key"
    ? `Next: ocx account add-key ${name} (pipe the key from a human-controlled stdin source; see ocx help account add-key)`
    : `Next: ocx account login ${name}`;
}

export function projectAccountHealth(
  account: { healthLabel?: unknown },
  provider: string,
  id: string,
): { health?: OAuthHealthLabel; healthAction?: string } {
  const health = HEALTH_LABELS.find(label => label === account.healthLabel);
  if (!health) return {};
  const name = commandSelector(provider);
  const selector = commandSelector(id);
  const reauth = provider === "openai" && id === "__main__"
    ? "ocx account main reauth --device"
    : name && selector ? `ocx account reauth ${name} --id ${selector}` : "ocx help account reauth";
  let healthAction: string | undefined;
  switch (health) {
    case "Reauthentication required":
    case "Refresh failed":
      healthAction = reauth;
      break;
    case "Verification required":
      healthAction = `Verify the account with the provider in a browser, then run: ${reauth}`;
      break;
    case "Account suspended":
      healthAction = `The provider suspended this account for a Terms of Service violation; appeal with the provider before running: ${reauth}`;
      break;
    case "Credential conflict":
      healthAction = "Ensure only one proxy process writes the credential store, then run: ocx doctor";
      break;
    case "Validation pending":
      healthAction = "Wait for quota recovery, then click Refresh quotas in the dashboard Codex account pool";
      break;
    case "Rate limited":
      healthAction = "Wait for the rate-limit cooldown or use another eligible account";
      break;
    case "Quota limited":
      healthAction = "Wait for quota recovery or use another eligible account";
      break;
  }
  return { health, ...(healthAction ? { healthAction } : {}) };
}
