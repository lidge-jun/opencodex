let credentialMutationEpoch = 0;
let lastMainMutationEpoch = 0;

export function mainCredentialChangedSince(epoch: number): boolean {
  return lastMainMutationEpoch > epoch;
}

/** Process-local fence advanced after every OpenCodex-owned credential publication. */
export function codexCredentialMutationEpoch(): number {
  return credentialMutationEpoch;
}

export function advanceCodexCredentialMutationEpoch(source: "main" | "pool" = "main"): number {
  credentialMutationEpoch += 1;
  if (source === "main") lastMainMutationEpoch = credentialMutationEpoch;
  return credentialMutationEpoch;
}
