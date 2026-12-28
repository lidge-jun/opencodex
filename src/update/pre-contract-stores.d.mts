/** Oldest and newest format the last builds without a contract read, by store id. */
export const PRE_CONTRACT_READS: Readonly<Record<string, readonly [oldest: number, newest: number]>>;
/** Format of each store in a home those builds wrote. */
export const PRE_CONTRACT_HOME: Readonly<Record<string, { readonly format: number; readonly kind: "data" | "derived" }>>;
