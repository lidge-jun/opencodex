import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import {
  setWindowsOwnerAclAsyncRunnerForTests,
  setWindowsOwnerAclRunnerForTests,
  type WindowsPrivateEntry,
} from "../../src/lib/windows-owner-acl";
import { setSyntheticWindowsPrincipalForTests } from "../../src/lib/windows-user-principal";

const PRINCIPAL_SID = "S-1-5-21-1-2-3-1001";
const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };

/** A protected DACL owned by the principal and granting it Full Control: what a completed harden leaves. */
function privateAcl(entries: readonly WindowsPrivateEntry[]) {
  const stdout = [
    `U|${PRINCIPAL_SID}|${PRINCIPAL_SID}|False`,
    ...entries.flatMap((entry, index) => [
      `E|${index}|${PRINCIPAL_SID}|4100|1`,
      `A|${index}|0|${entry.directory ? 3 : 0}|2032127|${PRINCIPAL_SID}|False`,
    ]),
    "END", "",
  ].join("\n");
  return { success: true, timedOut: false, stdout };
}

/**
 * The OS reports the private ACL a completed harden leaves, for a synthetic principal, and no ACL process is launched.
 * For a test that has another subject and touches so many paths that these processes are most of its time. Returns
 * what puts the real ones back. ACL policy has its own coverage in tests/windows/. On POSIX every seam is inert.
 */
export function stubWindowsAclProcesses(): () => void {
  setSyntheticWindowsPrincipalForTests(`*${PRINCIPAL_SID}`);
  setIcaclsRunnerForTests(() => ICACLS_OK);
  setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
  setWindowsOwnerAclRunnerForTests(privateAcl);
  setWindowsOwnerAclAsyncRunnerForTests(async entries => privateAcl(entries));
  return () => {
    setSyntheticWindowsPrincipalForTests(null);
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    setWindowsOwnerAclRunnerForTests(null);
    setWindowsOwnerAclAsyncRunnerForTests(null);
  };
}
