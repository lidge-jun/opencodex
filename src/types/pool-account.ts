/** Per-account egress for a pool account (`codexAccounts[].egress`). */
export interface PoolAccountEgress {
  proxy?: string | null;
  noProxy?: string | string[];
  /** Set on load: the route of the file, which holds a field this build does not know. */
  unreadable?: Readonly<Record<string, unknown>>;
}
