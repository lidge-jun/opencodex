/**
 * Gemini CLI, checked against `@google/gemini-cli` 0.74.1.
 *
 * The endpoint is only read from the environment, and `~/.gemini/.env` is the user's file for that. It counts only in
 * the API-key sign-in mode, which is `security.auth.selectedType` in `~/.gemini/settings.json`. The connection is
 * therefore three values in two files. There is no model list to write: the model is the one the user starts it with.
 */
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isLoopbackHostname, shouldInjectApiAuthHeader } from "../../codex/loopback-target";
import { readPath } from "../../integrations/merge";
import { absoluteClientPath } from "../client-path";
import { LOOPBACK_API_KEY_PLACEHOLDER } from "./constants";
import type { ExportContext, ManagedContribution, ManagedFragment, OpencodeLaunchEnv } from "./contracts";

export const GEMINI_CLI_SIGN_IN_MODE = "gemini-api-key";

/** `GEMINI_CLI_HOME` takes the place of the home directory, and `.gemini` is still added to it. */
export function geminiCliEnvPath(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  const override = env.GEMINI_CLI_HOME?.trim();
  return join(override ? absoluteClientPath(override, home, "GEMINI_CLI_HOME") : home, ".gemini", ".env");
}

/** An organisation's settings, which win over the user's, and its defaults, which do not. */
export function geminiCliSystemSettingsPaths(env: OpencodeLaunchEnv, platform: NodeJS.Platform = process.platform): [string, string] {
  const settings = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || (platform === "darwin" ? "/Library/Application Support/GeminiCli/settings.json"
    : platform === "win32" ? "C:\\ProgramData\\gemini-cli\\settings.json" : "/etc/gemini-cli/settings.json");
  return [settings, env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || join(dirname(settings), "system-defaults.json")];
}

export interface GeminiCliVariables {
  GOOGLE_GEMINI_BASE_URL: string;
  GEMINI_API_KEY: string;
}

/** The Google GenAI SDK adds `/v1beta` itself. Another path in front of it stays. */
function variablesFor({ baseUrl }: ExportContext): GeminiCliVariables {
  return { GOOGLE_GEMINI_BASE_URL: baseUrl.replace(/\/v1\/?$/, ""), GEMINI_API_KEY: LOOPBACK_API_KEY_PLACEHOLDER };
}

/** Refuses a listener that needs an admission key: Gemini CLI would send only the placeholder. */
export function buildGeminiCliClientConfig(ctx: ExportContext): GeminiCliVariables {
  if (shouldInjectApiAuthHeader(ctx.config) || !isLoopbackHostname(new URL(ctx.baseUrl).hostname)) {
    throw new Error("Gemini CLI's placeholder API key requires a loopback-only listener.");
  }
  return variablesFor(ctx);
}

export function summarizeGeminiCli(): { modelCount: number; modelsWithoutLimits: number } {
  return { modelCount: 0, modelsWithoutLimits: 0 };
}

/**
 * What the user already has serves as well as ours: a key of their own, which the loopback listener does not check, and
 * the sign-in mode when it is the right one. Such a value is not ours, so disconnect leaves it.
 */
export function buildGeminiCliContribution(ctx: ExportContext): ManagedContribution {
  const { GOOGLE_GEMINI_BASE_URL, GEMINI_API_KEY } = variablesFor(ctx);
  const owned = new Set((ctx.ownedPaths ?? []).map(path => path.join("\u0000")));
  const usersOwn = ({ path }: ManagedFragment): unknown =>
    owned.has(path.join("\u0000")) || ctx.document === undefined ? undefined : readPath(ctx.document, path);
  const key: ManagedFragment = { path: ["env", "GEMINI_API_KEY"], value: GEMINI_API_KEY };
  const signIn: ManagedFragment = { path: ["settings", "security", "auth", "selectedType"], value: GEMINI_CLI_SIGN_IN_MODE };
  return {
    clientId: "gemini-cli",
    fragments: [
      { path: ["env", "GOOGLE_GEMINI_BASE_URL"], value: GOOGLE_GEMINI_BASE_URL },
      ...(usersOwn(key) ? [] : [key]),
      ...(usersOwn(signIn) === GEMINI_CLI_SIGN_IN_MODE ? [] : [signIn]),
    ],
  };
}
