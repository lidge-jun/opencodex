import { withUnsavedEditUndo } from "../../config/live-undo";
import { assertPersistedConfigNotNewer } from "../../config/persisted-mutation";
import { isConfigWriteRefusal } from "../../config/write-refusal";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import type { ManagementPrincipal } from "../management-auth";
import { writesConfigFile } from "./config-write-routes";

/**
 * Refuse a config write on a file from a later build before its handler runs. The save checks again. A
 * principal limited to one capability is left to the handler, which rejects what it may not do.
 */
export function assertConfigWriteAllowed(method: string, pathname: string, principal?: ManagementPrincipal): void {
  const unlimited = principal === undefined || principal === "admin-token" || principal === "gui-session";
  if (unlimited && writesConfigFile(method, pathname)) assertPersistedConfigNotNewer();
}

/**
 * Answer a refused config write with 409 and its reason, and take the request's edits back out of the
 * live config. Most handlers edit it before they save, so the proxy would otherwise go on with a change
 * it just reported as refused.
 */
export async function withConfigRefusalBoundary(
  req: Request, config: OcxConfig, handle: () => Promise<Response | null>,
): Promise<Response | null> {
  try {
    return await (req.method === "GET" || req.method === "HEAD" ? handle() : withUnsavedEditUndo(config, isConfigWriteRefusal, handle));
  } catch (error) {
    if (!isConfigWriteRefusal(error)) throw error;
    return jsonResponse({ error: error.message, code: error.code }, 409, req, config);
  }
}
