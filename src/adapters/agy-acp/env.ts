/**
 * Scoped child-process environment for Antigravity CLI (`agy`) subprocesses. Offline `--version`
 * probes stay minimal; networked `agy acp` subprocesses delegate CA trust and egress validation to
 * `acp-core/env.ts` while excluding OpenCodex credentials, API keys, and unrelated shell state.
 */
import type { OcxProviderConfig } from "../../types";
import { applyAcpNetworkEgress, defaultAcpCaProbe, InvalidProviderEgressError, type AcpCaProbe } from "../acp-core/env";
import { baseScopedEnv } from "../coding-agent/turn";
import type { TurnWorkspace } from "./process";

const DENIED_KEYS = [
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI", "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT", "AGY_ACP_ENABLE_OAUTH", "AGY_ACP_FORCE_FILE_STORAGE",
  "ANTIGRAVITY_HARNESS_PATH", "BROWSER", "ELECTRON_RUN_AS_NODE", "CHROME_CRASHPAD_PIPE_NAME",
] as const;

/** Minimal offline environment for `agy --version`: no proxy, CA, or host credentials. */
export function agyAcpProbeEnv(
  workspace: Pick<TurnWorkspace, "tmp">,
  _hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {
    ...baseScopedEnv(),
    NO_COLOR: "1",
    TMPDIR: workspace.tmp,
    TEMP: workspace.tmp,
    TMP: workspace.tmp,
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
  };
  for (const key of DENIED_KEYS) delete env[key];
  return env;
}

/** Scoped environment for networked `agy acp` subprocesses. */
export function agyAcpNetworkEnv(
  workspace: Pick<TurnWorkspace, "tmp">,
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">,
  hostEnv: NodeJS.ProcessEnv = process.env,
  caProbe: AcpCaProbe = defaultAcpCaProbe,
): Record<string, string> {
  return applyAcpNetworkEgress(agyAcpProbeEnv(workspace, hostEnv), {
    providerName: "antigravity-acp",
    targetUrl: "https://antigravity.google",
    provider,
    hostEnv,
    extraCaCertKeys: ["AGY_CA_CERT"],
    caProbe,
  });
}

export { InvalidProviderEgressError };
