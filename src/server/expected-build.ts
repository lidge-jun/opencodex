import { BUILD_CHANGED_CODE, EXPECTED_BUILD_HEADER, runtimeBuildKey } from "../protocols/runtime-capabilities";
import { runtimeCapabilities } from "./runtime-capabilities";

/**
 * Refuse a management request that was prepared for another build of this server.
 *
 * The dashboard reads the running version before a write. A dashboard session cannot outlive the
 * process that issued it, but the admin token can, so a write that carries the token names the build
 * it was checked against. Without the header nothing changes for a caller.
 */
export function expectedBuildRefusal(req: Request): Response | null {
  const expected = req.headers.get(EXPECTED_BUILD_HEADER);
  if (expected === null || expected === runtimeBuildKey(runtimeCapabilities)) return null;
  return Response.json({
    error: "opencodex was replaced by another build before this change arrived. Nothing was saved. Try again.",
    code: BUILD_CHANGED_CODE,
  }, { status: 412, headers: { "Cache-Control": "no-store" } });
}
