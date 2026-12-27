import { poolSettingsCapability } from "../../oauth/pool-settings-capability";
import { collectProviderCircuitStates } from "../../providers/account-pool/unified-pool-contract";
import type { OcxConfig } from "../../types";

/** Opt-in on the final roster, after any quota probes. Never expose IDs outside that response. */
export function rosterCircuits(
  req: Request, config: OcxConfig, provider: string, rows: readonly { id: string }[],
  genericCircuits?: ReturnType<typeof collectProviderCircuitStates>,
) {
  if (!rows.length || req.headers.get("X-OpenCodex-Pool-Circuits") !== "1") return {};
  const kind = poolSettingsCapability(provider, config.providers[provider]);
  if (!kind) return {};
  const { circuitState, accountCircuitStates } = kind === "generic" && genericCircuits
    ? genericCircuits : collectProviderCircuitStates(config, provider, kind);
  const visible = new Set(rows.map(row => row.id));
  return { pool: {
    provider, kind, circuitState,
    accountCircuitStates: Object.fromEntries(Object.entries(accountCircuitStates).filter(([id]) => visible.has(id))),
  } };
}
