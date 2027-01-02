import { SERVICE_STAY_OUT_EXIT_CODE, WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE } from "../update/stop-contract.mjs";

// Only wrappers advertising this protocol understand a nonzero intentional exit.
export const WINDOWS_WRAPPER_PROTOCOL_ENV = "OCX_WINDOWS_WRAPPER_PROTOCOL";
export { WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE };

export function serviceStayOutExitCode(env: NodeJS.ProcessEnv = process.env): number {
  return env.OCX_SERVICE === "1" && env[WINDOWS_WRAPPER_PROTOCOL_ENV] === "1"
    ? WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE : SERVICE_STAY_OUT_EXIT_CODE;
}
