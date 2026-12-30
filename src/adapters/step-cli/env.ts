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
