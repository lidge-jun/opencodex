/**
 * The service-state mutation lease for `ocx start` and the paths it shares, which may be the first to
 * write in a new home. The lease puts its lock directory in the home, so the home is claimed first;
 * claimed later it would not be empty any more, and `ocx uninstall` would refuse to remove it.
 */
import { dirname, resolve } from "node:path";
import { getConfigDir } from "../config/paths";
import { claimEmptyHome } from "../lib/config-ownership-create.mjs";
import { acquireOwnershipMutationLease, type OwnershipMutationLease } from "./ownership-mutation-lease.mjs";
import { serviceStatePaths } from "./state";

export { acquireOwnershipMutationLease };

export function acquireHomeMutationLease(): OwnershipMutationLease {
  const statePaths = serviceStatePaths();
  const authority = statePaths.at(-1);
  // With a custom OPENCODEX_HOME the lock lives in the default home, which this process does not use.
  if (authority && resolve(dirname(authority)) === resolve(getConfigDir())) claimEmptyHome(getConfigDir());
  return acquireOwnershipMutationLease(statePaths);
}
