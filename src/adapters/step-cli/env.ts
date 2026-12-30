import { baseScopedEnv } from "../coding-agent/turn";
import { stepCliSessionDir } from "./profiles";

/**
 * Scoped child-process environment for one StepCode session (§六/§十四). No credential is layered here
 * on purpose. There is deliberately no `STEPCODE_AUTH_PATH` here for the same reason — an explicit
 * auth path would be a second credential reference for this adapter to keep correct.
 */
export function buildStepCliEnv(
  openCodexHome: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = { ...baseScopedEnv() };
  const user = hostEnv.USER;
  if (user) env.USER = user;
  env.STEP_CODING_AGENT_SESSION_DIR = stepCliSessionDir(openCodexHome);
  return env;
}

/**
 * Keep the operator's StepCode profile (`step_plan`, `step_plan_oversea`, …) intact. The profile
 * lives in `auth.json` beside the credential and decides both the model endpoint and the region.
 */
export const STEP_CLI_FORBIDDEN_ENV_PREFIXES: readonly string[] = Object.freeze([
  "STEP_",
  "STEPCODE_",
  "OPENCODEX_",
]);

/** Report any env key a caller is about to pass that the scoped builder must never forward. */
export function forbiddenStepCliEnvKeys(keys: readonly string[]): string[] {
  return keys.filter(key => STEP_CLI_FORBIDDEN_ENV_PREFIXES.some(prefix => key.startsWith(prefix)));
}
