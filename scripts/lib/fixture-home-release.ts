import { createHash } from "node:crypto";
import { resolve } from "node:path";

export const FIXTURE_PACKAGE = "@bitkyc08/opencodex";
export const FIXTURE_VERSION = "2.100.38";
/** The registry's integrity value for the pinned tarball. A republished or altered package stops the capture. */
export const FIXTURE_INTEGRITY =
  "sha512-UB7QyFDAMDfkdPV15ChVrl4ZfoAmfFJysJ6vGZn05s9b2MXkyk7CeCX2yS2RDmBa4CIDx7tr3+pSkf5GclnImg==";

export const FIXTURE_HOMES_ROOT = resolve(import.meta.dir, "../..", "tests", "fixtures", "homes");

export function tarballIntegrity(bytes: Uint8Array): string {
  return "sha512-" + createHash("sha512").update(bytes).digest("base64");
}

export const FIXTURE_LISTENER = Object.freeze({ hostname: "127.0.0.1", port: 0 });
