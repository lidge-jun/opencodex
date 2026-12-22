import { expect, test } from "bun:test";
import { agyAcpNetworkEnv, agyAcpProbeEnv } from "../../src/adapters/agy-acp/env";

const workspace = { tmp: "/tmp/test" };
const denied = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_GENAI_USE_VERTEXAI", "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "AGY_ACP_CCPA_PROJECT", "AGY_ACP_ENABLE_OAUTH", "AGY_ACP_FORCE_FILE_STORAGE", "ANTIGRAVITY_HARNESS_PATH", "BROWSER", "ELECTRON_RUN_AS_NODE", "CHROME_CRASHPAD_PIPE_NAME"];

test("child environments exclude inherited credentials and disable updates", () => {
  const saved = Object.fromEntries(denied.map(key => [key, process.env[key]]));
  try {
    for (const key of denied) process.env[key] = "secret";
    for (const env of [agyAcpProbeEnv(workspace), agyAcpNetworkEnv(workspace)]) {
      for (const key of denied) expect(env[key]).toBeUndefined();
      expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
    }
  } finally {
    for (const key of denied) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key];
  }
});

test("Linux CA discovery uses the first absolute regular file and respects explicit trust", () => {
  const seen: string[] = [];
  const deps = { platform: "linux" as NodeJS.Platform, isFile: (path: string) => { seen.push(path); return path === "/etc/ssl/certs/ca-certificates.crt"; } };
  expect(agyAcpNetworkEnv(workspace, undefined, { NIX_SSL_CERT_FILE: "relative" }, deps).SSL_CERT_FILE).toBe("/etc/ssl/certs/ca-certificates.crt");
  expect(seen).toEqual(["/etc/ssl/certs/ca-bundle.crt", "/etc/ssl/certs/ca-certificates.crt"]);
  seen.length = 0;
  expect(agyAcpNetworkEnv(workspace, undefined, { NIX_SSL_CERT_FILE: "/nix/ca" }, { ...deps, isFile: path => path === "/nix/ca" }).SSL_CERT_FILE).toBe("/nix/ca");
  expect(agyAcpNetworkEnv(workspace, undefined, { SSL_CERT_FILE: "/custom" }, deps).SSL_CERT_FILE).toBe("/custom");
  expect(agyAcpNetworkEnv(workspace, undefined, { SSL_CERT_DIR: "/custom" }, deps).SSL_CERT_FILE).toBeUndefined();
  expect(agyAcpNetworkEnv(workspace, undefined, {}, { ...deps, platform: "darwin" }).SSL_CERT_FILE).toBeUndefined();
  expect(seen).toEqual([]);
});
