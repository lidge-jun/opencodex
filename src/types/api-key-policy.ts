/** One consumption ceiling of an API key, over a calendar period in UTC. */
export interface OcxApiKeyBudget {
  id: string;
  /** `usd` is the dashboard's estimated cost; `tokens` its displayed total; `requests` counts statuses below 400. */
  metric: "usd" | "tokens" | "requests";
  limit: number;
  /** Calendar period in UTC; `week` starts on Monday; `total` never resets. */
  period: "day" | "week" | "month" | "total";
  /** Resolved provider this budget covers. Absent covers every provider. */
  provider?: string;
  /** Resolved model this budget covers, bare or `provider/model`. Absent covers every model. */
  model?: string;
}

/** Lifecycle and consumption policy of a generated data-plane key, on top of its scope. */
export interface OcxApiKeyPolicy {
  /**
   * Suspends the key without deleting it. A disabled key is refused at admission exactly like an
   * unknown one, on every data-plane surface. Absent means enabled.
   */
  disabled?: boolean;
  /** ISO 8601 instant from which the key is refused at admission. Absent means it never expires. */
  expiresAt?: string;
  /**
   * Consumption ceilings for this key. Absent or empty means unlimited. See
   * `structure/api-key-policies.md` for how consumption is counted and enforced.
   */
  budgets?: OcxApiKeyBudget[];
}
