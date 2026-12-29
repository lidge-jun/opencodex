/**
 * Repair saved Devin rows from the retired `devin-cli` ACP provider. Custom-named rows fail closed
 * so credentials are never silently redirected; retired ACP identity URLs repoint to api-server.
 */
import { DEVIN_DEFAULT_API_SERVER } from "../oauth/devin/api-base";
import type { OcxConfig } from "../types";

export interface DevinCliAuthModeProjection {
  config: OcxConfig;
  changed: boolean;
  warnings: string[];
}

/** The adapter id the removed ACP transport was registered under. */
const RETIRED_ACP_ADAPTER = "devin-cli";
/** Identity-only URL the ACP rows carried; never a destination. */
const RETIRED_ACP_IDENTITY_HOST = "cli.devin.ai";

/** Exported for the merge migration, which applies the same rule to the row it moves. */
export function isRetiredDevinAcpIdentityUrl(baseUrl: string | undefined): boolean {
  if (typeof baseUrl !== "string") return false;
  try {
    return new URL(baseUrl).hostname.toLowerCase() === RETIRED_ACP_IDENTITY_HOST;
  } catch {
    return false;
  }
}

export function projectDevinCliAuthMode(config: OcxConfig): DevinCliAuthModeProjection {
  const warnings: string[] = [];
  let changed = false;

  for (const [name, row] of Object.entries(config.providers ?? {})) {
    if (!row || row.adapter !== RETIRED_ACP_ADAPTER) continue;
    if (name !== RETIRED_ACP_ADAPTER) {
      warnings.push(
        `left custom provider "${name}" unchanged because adapter ${RETIRED_ACP_ADAPTER} was removed: `
        + "the row was not migrated; switch its adapter to devin and configure Devin authentication "
        + "explicitly before using this provider.",
      );
      continue;
    }
    row.adapter = "devin";
    changed = true;
    let detail = "";
    if (isRetiredDevinAcpIdentityUrl(row.baseUrl)) {
      // The shared default, not a second copy of the host: a migration that
      // hardcodes it would keep writing the old address after the default moves.
      row.baseUrl = DEVIN_DEFAULT_API_SERVER;
      detail = ` and repointed its baseUrl at ${DEVIN_DEFAULT_API_SERVER}`;
    }
    warnings.push(
      `rewrote "${name}" adapter ${RETIRED_ACP_ADAPTER} -> devin${detail}: the local ACP transport `
      + "was removed, and Devin now streams over Cognition's api-server with the credential the "
      + "installed CLI already holds.",
    );
  }

  return { config, changed, warnings };
}
