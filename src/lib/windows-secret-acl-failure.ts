import type { AclFailureDiagnostics } from "./windows-secret-acl";

/** What the message depends on: the bounded record on a sanitized ACL error, never raw output. */
type IcaclsFailure = Pick<AclFailureDiagnostics, "stage" | "exitCode" | "spawnErrorCode">;

/** icacls reports its own errors as small Windows codes. These mean that something else ended it. */
const ENDED_FROM_OUTSIDE: ReadonlySet<number | null> = new Set([-1, 255, 0xffffffff]);

/** Tell a blocked icacls.exe apart from a volume that has no per-user permissions. */
function describeIcaclsFailure(failure: IcaclsFailure | undefined): string {
  const spawnError = failure?.spawnErrorCode;
  const blocked = failure?.stage === "spawn_failed"
    ? spawnError === "EPERM" || spawnError === "EACCES"
    : failure !== undefined && ENDED_FROM_OUTSIDE.has(failure.exitCode);
  if (blocked) return "icacls.exe was stopped before it could finish; antivirus or endpoint protection may be blocking it";
  if (failure?.stage === "spawn_failed") return `icacls.exe could not be started${spawnError ? ` (${spawnError})` : ""}`;
  return "icacls command error; filesystem may not support per-user NTFS ACLs";
}

/**
 * Turn an error from a failed ACL operation into a safe message with an honest cause.
 * It never contains the raw error or a path, because the home path can name the user.
 */
export function describeAclFailure(error: unknown, failure: IcaclsFailure | undefined): string {
  const code = error instanceof Error && "code" in error ? String((error as NodeJS.ErrnoException).code) : "";
  switch (code) {
    case "ETIMEDOUT":
      return "ACL hardening timed out (ETIMEDOUT) — transient icacls stall; the volume may still support per-user NTFS ACLs";
    case "EPERM":
    case "EACCES":
      return `ACL hardening failed (${code}) — permission denied running icacls`;
    case "EICACLS":
      return `ACL hardening failed (EICACLS) — ${describeIcaclsFailure(failure)}`;
    case "EACLIDENTITY":
      return "ACL hardening failed (EACLIDENTITY) — the effective Windows account SID could not be resolved";
    case "EACLVERIFY":
      return "ACL hardening failed (EACLVERIFY) — the resulting permissions could not be verified";
    default:
      return `ACL hardening failed${code ? ` (${code})` : ""} — filesystem may not support per-user NTFS ACLs`;
  }
}
