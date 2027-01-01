/**
 * Child-process prelude for route-intent scenarios, whose subject is client materialization, not NTFS ACLs.
 *
 * On Windows every client lifecycle lock acquisition re-verifies the lock directory with a PowerShell
 * ACL read and re-hardens the lock file with icacls: the directory proof deliberately carries no memo,
 * and the file memo is keyed on ctime, which every write in that directory moves. A route-intent apply
 * takes that lock once per integration client, so a connect, two syncs and a disconnect come to a few
 * hundred acquisitions and several hundred real processes. On the hosted Windows runner that put one
 * scenario at 25-40s against its 40s spawn budget, with no difference in outcome.
 *
 * Import it FIRST in the --eval source (import './tests/helpers/windows-acl-process-stubs';), before any
 * module that may consult the principal or harden a path while loading. A test in the runner's own process
 * calls stubWindowsAclProcesses itself and undoes it.
 */
import { stubWindowsAclProcesses } from "./windows-acl-stub";

stubWindowsAclProcesses();
