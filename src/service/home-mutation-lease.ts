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
