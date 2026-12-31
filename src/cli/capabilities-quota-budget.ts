import type { Capability } from "./capability-types";

/** Rows of the live quota and workflow budget commands. */
export const QUOTA_BUDGET_CAPABILITIES: readonly Capability[] = [
  {
    command: ["quota"],
    bannerLines: ["ocx quota [--provider <id>] Quota left per provider and account, resets, and status"],
    usage: "ocx quota [--provider <id>] [--refresh] [--json]",
    summary: "Show remaining quota, reset times and status for each provider and account that reports quota.",
    routes: [{ method: "GET", path: "/api/unified-quotas" }],
    flags: [
      { name: "--provider", value: "string", summary: "Show one configured provider id." },
      { name: "--refresh", value: "boolean", summary: "Refresh provider reports globally before filtering the output. Otherwise show only held readings." },
      { name: "--json", value: "boolean", summary: "Emit the ocx.unified-quotas/1 payload unchanged." },
    ],
    mutates: false, json: "payload",
    details: [
      "Without --refresh nothing is sent upstream. READ gives the age of each reading.",
      "Status is ok, warn at 30% left or less (70% used), critical at 10% left or less (90% used) and exhausted at 0% left (99.5% used), or sign in again, paused, read failed or unknown. A spent credit allowance shows critical when a recent routing check says the provider's single API key can still serve. An open or half-open circuit is named beside it.",
      "On a Remote Link Child the Home answers and MACHINE names it; --refresh is refused there. ocx provider quota keeps its own report format.",
    ],
  },
  {
    command: ["budget", "status"],
    usage: "ocx budget status [--root <id>] [--limit <1-64>] [--json]",
    summary: "Show what each running workflow has used of its fan-out ceilings.",
    routes: [{ method: "GET", path: "/api/workflow-budget" }],
    flags: [
      { name: "--root", value: "string", summary: "Show one workflow by its root id." },
      { name: "--limit", value: "number", summary: "Newest workflows and events to show, 1-64; the server default is 20." },
      { name: "--json", value: "boolean", summary: "Emit the management payload." },
    ],
    mutates: false, json: "payload",
    details: ["A bare ocx budget is equivalent. The counts are memory of the running proxy. An untracked --root is a normal empty answer with exit 0. Refused on a Remote Link Child; run it on the Home."],
  },
  {
    command: ["budget", "clear"],
    usage: "ocx budget clear --root <id> [--json]",
    summary: "Let one refused workflow continue by clearing its windowed send and subagent counts.",
    routes: [{ method: "POST", path: "/api/workflow-budget/clear" }],
    flags: [
      { name: "--root", value: "string", required: true, summary: "Root id from ocx budget status." },
      { name: "--json", value: "boolean", summary: "Emit the receipt with the counts from before the clear." },
    ],
    mutates: true, json: "payload",
    details: ["Clears one workflow only. Running turns, token spend and the lifetime send count stay. An untracked root exits 4. Refused on a Remote Link Child; run it on the Home."],
  },
  {
    command: ["inspect", "accounts"],
    usage: "ocx inspect accounts --provider <id> [--json]",
    summary: "Explain why automatic selection can or cannot pick each account of one OAuth login.",
    routes: [{ method: "GET", path: "/api/oauth/accounts/diagnostics" }],
    flags: [
      { name: "--provider", value: "string", required: true, summary: "OAuth provider id, such as anthropic or kiro." },
      { name: "--json", value: "boolean", summary: "Emit the diagnostics payload, including the eligible model ids." },
    ],
    mutates: false, json: "payload",
    details: ["Shows whether automatic selection may pick the account, its cooldown, requests in flight and the last token refresh of this proxy process. An account it may not pick can still serve as the active one when there is no alternative, unless it is paused or needs a new sign-in. Rows carry the account id only. Read-only, sends nothing upstream. Refused on a Remote Link Child; run it on the Home."],
  },
];
