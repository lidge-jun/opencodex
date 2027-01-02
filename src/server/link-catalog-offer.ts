import { isAdmissionCurrent, type DataPlaneAdmission } from "./auth-cors";
import { canCancelLinkCatalogTurn } from "./link-turn";
import type { OcxConfig } from "../types";

/** The request, when its Child did not prove on this connection that it ends the turns it cancels. */
export function linkWithoutPersistentOffer(
  req: Request, ingress: string, admission: DataPlaneAdmission, config: OcxConfig,
): Request | undefined {
  if (ingress !== "hub-link") return undefined;
  return canCancelLinkCatalogTurn(req, admission) && isAdmissionCurrent(admission, config) ? undefined : req;
}
