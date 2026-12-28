/**
 * Scoped child-process environment for `Grok Build (ACP)` (`grok`).
 *
 * Built on `acp-core/env.ts`:
 * - Scrubs unrelated provider credentials (`OPENAI_*`, `ANTHROPIC_*`, `CURSOR_*`, `GEMINI_*`,
 *   `OPENCODEX_*`, `OCX_*`, etc.) AND drops host `XAI_API_KEY` so a stray shell API key can never
 *   silently bill the xAI API instead of the signed-in Grok Build account.
 * - Pins `GROK_HOME` last when a named profile directory is active so extra env cannot escape
 *   profile isolation.
 * - Validates optional provider `proxy` / `noProxy` egress through `applyAcpNetworkEgress`.
 */
import type { OcxProviderConfig } from "../../types";
import { applyAcpNetworkEgress, buildScopedAcpEnv, InvalidProviderEgressError, type AcpCaProbe } from "../acp-core/env";
import type { AcpTurnWorkspace } from "../acp-core/process";
import { GROK_ACP_PROVIDER_ID } from "./metadata";

export const GROK_HOME_ENV = "GROK_HOME";
const GROK_EGRESS_TARGET_URL = "https://cli-chat-proxy.grok.com";

export interface GrokEnvOptions {
  hostEnv?: NodeJS.ProcessEnv;
  /** Isolated named-profile `GROK_HOME` directory (pinned last when set). */
  profileDir?: string;
  extraEnv?: Record<string, string>;
}

/** Offline/probe scoped environment for `grok --version` and local metadata commands. */
export function grokAcpProbeEnv(
  workspace: Pick<AcpTurnWorkspace, "tmp">,
  options: GrokEnvOptions = {},
): Record<string, string> {
  const hostEnv = options.hostEnv ?? process.env;
  const pinnedEnv: Record<string, string> = {};
  if (options.profileDir) {
    pinnedEnv[GROK_HOME_ENV] = options.profileDir;
  } else {
    const inheritedGrokHome = hostEnv[GROK_HOME_ENV]?.trim();
    if (inheritedGrokHome) pinnedEnv[GROK_HOME_ENV] = inheritedGrokHome;
  }
  return buildScopedAcpEnv({
    workspace,
    hostEnv,
    deniedKeys: ["XAI_API_KEY", "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN", "CURSOR_CONFIG_DIR"],
    extraEnv: options.extraEnv,
    pinnedEnv,
  });
}

/**
 * Networked scoped environment for `grok agent --no-leader stdio` turns and `grok usage --json`.
 * Throws {@link InvalidProviderEgressError} if `provider.proxy` or `provider.noProxy` is malformed.
 */
export function grokAcpNetworkEnv(
  workspace: Pick<AcpTurnWorkspace, "tmp">,
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">,
  options: GrokEnvOptions = {},
  caProbe?: AcpCaProbe,
): Record<string, string> {
  const base = grokAcpProbeEnv(workspace, options);
  return applyAcpNetworkEgress(base, {
    providerName: GROK_ACP_PROVIDER_ID,
    targetUrl: GROK_EGRESS_TARGET_URL,
    provider,
    hostEnv: options.hostEnv,
    caProbe,
  });
}

export { InvalidProviderEgressError };
