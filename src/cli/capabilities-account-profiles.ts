import type { Capability, CapabilityFlag, CapabilityRoute } from "./capability-types";

const get = (path: string): CapabilityRoute => ({ method: "GET", path });
const post = (path: string): CapabilityRoute => ({ method: "POST", path });
const put = (path: string): CapabilityRoute => ({ method: "PUT", path });

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const numeric = (name: string, summary: string): CapabilityFlag => ({ name, value: "number", summary });
const jsonFlag = (summary: string): CapabilityFlag => toggle("--json", summary);

type Options = Pick<Capability, "mutates" | "json" | "details" | "usage">
  & Partial<Pick<Capability, "routes" | "flags">>;

function account(path: string, summary: string, options: Options): Capability {
  const { mutates, json, routes = [], flags = [], ...help } = options;
  return { command: path.split(" "), summary, routes, flags, mutates, json, ...help };
}

/** Sign-in, listing, pause, pool-policy and import rows of `ocx account`. */
export const ACCOUNT_PROFILE_CAPABILITIES: readonly Capability[] = [
  account("account login", "Log in to an OAuth provider; Kiro can add a native device account.", {
    mutates: true, json: "payload",
    routes: [post("/api/oauth/login"), get("/api/oauth/status"), post("/api/oauth/login/code"), post("/api/codex-auth/login"), get("/api/codex-auth/login-status"),
      post("/api/codex-auth/login/code")],
    flags: [text("--id", "Account ID; provider OAuth requires --reauth when supplied."), toggle("--reauth", "Reauthenticate an existing account."),
      toggle("--device", "Codex device flow or xAI device authorization; a no-op for already-device-native kimi, nous and github-copilot."),
      text("--method", "Kiro only: builder-id, google or github; add-only and incompatible with --reauth, --id, --device or --code."),
      text("--code", "Use - to read authorization material from stdin."), toggle("--no-wait", "Return after flow start."),
      jsonFlag("Emit the command result as JSON; xAI --device requires --no-wait."),
      text("--open-browser", "on or off for browser-capable login; rejected for explicit/native device flows."),
      text("--add-account", "Fresh generic OAuth login only: on forces a fresh flow, off permits existing import preference. Not supported with reauth/Codex/Kiro method."),
      toggle("--accept-antigravity-risk", "google-antigravity only: accept the Google account-ban risk without the interactive y/N prompt.")],
    usage: "ocx account login <provider> [--id <account-id>] [--reauth] [--device] [--method <builder-id|google|github>] [--code -] [--no-wait] [--open-browser <on|off>] [--add-account <on|off>] [--accept-antigravity-risk] [--json]",
    details: ["openai, codex and chatgpt address the Codex pool. Native main uses the separate account main reauth flow.",
      "google-antigravity (login and reauth) prints an account-ban warning and needs a y answer on a terminal or --accept-antigravity-risk; otherwise it is refused before any request. Agent-driven runs are refused even with the flag (AGENTS_INSTALL.md).",
      "Login is a human authorization handoff. Codes, verification material and credentials must not be copied into agent transcripts. Legacy argv code input warns about exposure; use stdin.",
      "No --live flag is implemented. Provider OAuth --id requires --reauth; --method is Kiro add-only.",
      "Omitted options preserve each flow's existing defaults. Explicit browser flags are refused for Codex device, known native-device providers and native Kiro method; add-account is refused for reauth/Codex/Kiro method.",
      "Start/code/poll are pinned; human verification remains required. Only public handoff/flow/state fields are printed. Completed-but-validation/catalog-pending outcomes remain visible and nonzero."] }),
  { command: ["account", "low-quota-events"], summary: "Show recent Codex low-quota notifications and pause saves, newest first.",
    usage: "ocx account low-quota-events [--limit N] [--json]", routes: [get("/api/codex-auth/low-quota-events")],
    flags: [numeric("--limit", "Non-negative integer. Defaults to 20, capped at 100."), jsonFlag("Emit the events array in an object.")], mutates: false, json: "payload",
    details: ["Reads only the running proxy's in-memory ledger. No provider is contacted."] },
  account("account history", "Cached quota observations for one stored Codex pool account or the read-only pool-window diagnostic.", {
    mutates: false, json: "payload", routes: [get("/api/codex-auth/quota/history"), get("/api/codex-auth/quota/pool-windows")],
    flags: [jsonFlag("Emit the bounded observation history or pool-window diagnostic."), numeric("--limit", "Return the newest 1 to 200 observations."),
      toggle("--pool-windows", "Read the cached pool-wide five-hour window diagnostic without an account id.")],
    details: ["Use account history openai <pool-account-id> for one account, or account history openai --pool-windows for the pool diagnostic. Reads cached observations only; no refresh, warmup, timer or synthetic activation. Native main is not included.",
      "The pool diagnostic uses fresh current-generation shared five-hour windows with known weekly headroom, reports stale, missing, weekly-blocked and unknown rows separately, and labels the spacing target hypothetical without proposing an activation time."],
    usage: "ocx account history openai <pool-account-id> [--limit <1-200>] [--json] | ocx account history openai --pool-windows [--json]" }),
  account("account main reauth", "Reauthenticate the native main Codex login with a device code (#3898); headless hubs need no Codex App or keyring.", {
    mutates: true, json: "payload",
    routes: [post("/api/codex-auth/main/reauth-device"), get("/api/codex-auth/main/reauth-device"), { method: "DELETE", path: "/api/codex-auth/main/reauth-device" }],
    flags: [toggle("--device", "Run the device-code flow (the only reauth mode)."), toggle("--no-wait", "Print the flow handle and code without waiting for completion."),
      text("--flow", "Flow id for status and cancel."), jsonFlag("Emit the flow status as JSON.")],
    details: ["Same-identity native main device reauthentication; pool login endpoints are separate. Human authorization is required and credentials are never printed.",
      "Start requires --device; --no-wait returns a flow handle. Follow with account main reauth status --flow <id> or account main reauth cancel --flow <id>. Status/cancel require --flow and reject --device/--no-wait.",
      "Returned verification URLs and device codes are human handoff material; keep them out of agent transcripts."],
    usage: "ocx account main reauth --device [--no-wait] [--json]" }),
  account("account list", "List live Codex, OAuth and API-key accounts with account and pool circuits and optional quota readings.", {
    mutates: false, json: "envelope",
    routes: [get("/api/oauth/providers"), get("/api/codex-auth/accounts"), get("/api/codex-auth/active"), get("/api/oauth/accounts"), get("/api/providers/keys")],
    flags: [toggle("--all", "Include notes for providers with no stored accounts."),
      toggle("--quota", "Include quota observations; OAuth and supported API-key providers may probe upstream."),
      toggle("--refresh", "With --quota, bypass quota cache; otherwise has no effect."), jsonFlag("Emit the command result as JSON.")],
    details: ["When reported, circuitState is closed, open or half-open. Missing evidence is unknown.",
      "Omitting provider discovers OAuth providers and includes configured families. JSON includes accounts, notes and optional pools with provider, kind, circuitState and accountCircuitStates. The same roster requests carry the pool observations.",
      "Default listing is observational. --quota can probe provider quotas; --refresh is only acted on together with --quota. A refresh observation is not pending-account validation consent."],
    usage: "ocx account list [provider] [--all] [--quota [--refresh]] [--json]" }),
  account("account agy", "Register and select a host-local Antigravity ACP sign-in.", {
    mutates: true, json: "none",
    usage: "ocx account agy [status|list] [--provider <id>] [--refresh] [--json] | add [name] | login <name|default> | use <name|default> | remove <name>",
    details: ["Without an action it runs status. Add, login, use and remove run on this machine and send no management request. An omitted name becomes the next free account-N. Add opens agy's interactive login. Login signs in again to an existing account and keeps its CLI data and pool place. The old login stays until the new one completes. Use sets the starting account for new ACP turns; accountPoolStrategy on the provider decides when another account serves. Remove deletes a named local profile. Removing the selected profile restores the default."] }),
  { command: ["account", "agy", "status"], summary: "Show quota, strategy, accounts in use and cooldowns of the Antigravity CLI accounts.",
    routes: [get("/api/antigravity-acp/accounts")], mutates: false, json: "payload",
    flags: [text("--provider", "Provider whose strategy, proxy and polling settings apply; defaults to antigravity-acp."),
      toggle("--refresh", "Read quota again through the Antigravity CLI and wait for it."), jsonFlag("Emit the proxy's account, quota and cooldown report.")],
    usage: "ocx account agy status [--provider <id>] [--refresh] [--json]",
    details: ["Needs a running proxy on this machine, on macOS or Linux; a Remote Link Child refuses it. Without --refresh a slow first reading prints as checking."] },
  { command: ["account", "agy", "list"], summary: "List the Antigravity CLI accounts; names only when no local proxy can answer.",
    routes: [get("/api/antigravity-acp/accounts")], mutates: false, json: "payload",
    flags: [text("--provider", "Same as account agy status."), toggle("--refresh", "Same as account agy status."),
      jsonFlag("Emit the proxy's report, or source: local with names, the selected account and signed-out ones.")],
    usage: "ocx account agy list [--provider <id>] [--refresh] [--json]",
    details: ["Prints the same report as status. When no local proxy can answer, also on a connected client or Remote Link Child, it reads the names on this machine and says so on stderr."] },
  { command: ["account", "quota"], summary: "Show unified quota readings for all providers or one provider.", routes: [get("/api/providers"), get("/api/unified-quotas")],
    mutates: false, json: "payload",
    flags: [toggle("--refresh", "Refresh provider reports globally before filtering the output."), jsonFlag("Emit the ocx.unified-quotas/1 snapshot.")],
    usage: "ocx account quota [provider] [--refresh] [--json]",
    details: ["Passive by default. A named provider must be configured and enabled. A Remote Link Child reads from Home and refuses refresh."] },
  { command: ["account", "diagnostics"], summary: "Explain eligibility, cooldowns, in-flight work and last refresh for OAuth accounts.",
    routes: [get("/api/oauth/accounts/diagnostics")], mutates: false, json: "payload", flags: [jsonFlag("Emit OAuth account diagnostics and eligible models.")],
    usage: "ocx account diagnostics <provider> [--json]", details: ["Passive OAuth-only read on the running proxy."] },
  { command: ["account", "failover"], summary: "Read or set how many consecutive transient failures move new sessions to another Codex account.",
    routes: [get("/api/pool/settings"), put("/api/pool/settings"), get("/api/codex-auth/active")], mutates: true, json: "envelope",
    flags: [jsonFlag("Emit upstreamFailoverThreshold and whether failover is enabled.")], usage: "ocx account failover openai [status|<0-20>] [--json]",
    details: ["Omit the value to read it. A Remote Link Child can read the Home threshold but cannot change it. A write applies to the running proxy at once, is saved, and is confirmed by reading it back. 0 turns failover off; the default is 3."] },
  account("account import-orca", "Preview or register read-only links to Orca-managed Codex accounts without another login.", {
    mutates: true, json: "envelope",
    flags: [{ name: "--source", value: "string", required: true, summary: "Orca data directory containing codex-accounts." },
      { name: "--registry", value: "string", required: true, summary: "The chosen Orca profile's orca-data.json account registry." },
      toggle("--apply", "Register new accounts; requires a stopped proxy. Default is preview."),
      jsonFlag("Emit counts and fixed invalid-reason codes without credentials or source paths.")],
    details: ["Local files only; never copies refresh tokens or changes Orca authentication files.",
      "Skips existing ChatGPT identities. New accounts remain pending until dashboard validation.",
      "Orca must keep the source login available and refreshed; a missing or expired source fails closed.",
      "Mixed eligible and invalid entries exit successfully; an all-invalid result exits nonzero."],
    usage: "ocx account import-orca --source <orca-data-directory> --registry <orca-data.json> [--apply] [--json]" }),
  account("account refresh", "Refresh account quotas without model validation; pending Codex accounts require dashboard consent.", {
    mutates: true, json: "envelope", routes: [post("/api/codex-auth/accounts/refresh"), get("/api/codex-auth/active"), get("/api/provider-quotas")],
    flags: [jsonFlag("Emit the refresh result as JSON.")],
    details: ["CLI/admin-token refreshes only observe usage. After quota recovery, a human must click Refresh quotas in the dashboard to authorize model validation. Do not mint a GUI session to work around this consent boundary."],
    usage: "ocx account refresh <provider> [--json]" }),
  account("account grok-reset-coupons", "Inspect Grok reset coupons. Redeem coupons in the OCX dashboard.", {
    mutates: false, json: "payload", routes: [get("/api/grok/reset-coupons")], flags: [jsonFlag("Emit the coupon inventory as JSON.")],
    details: ["Omit the account ID to inspect the selected xAI account. To redeem, open the account’s ticket badge under Providers > xAI Grok > Accounts in the dashboard."],
    usage: "ocx account grok-reset-coupons [<account-id>] [--json]" }),
  account("account pause", "Exclude one account in a Codex, Anthropic, generic OAuth or API-key pool from automatic selection.", {
    mutates: true, json: "envelope",
    routes: [get("/api/codex-auth/accounts"), put("/api/codex-auth/accounts/pause"), get("/api/oauth/accounts"), put("/api/oauth/accounts/pause"), get("/api/providers/keys"),
      put("/api/providers/keys/pause")],
    flags: [jsonFlag("Emit the pause result as JSON.")],
    details: ["Codex pause unbinds pinned threads and selects a fallback when possible; with no fallback, the paused account cannot dispatch until resumed. Anthropic and generic OAuth pause exclude the account from new requests, failover and refresh, and an all-paused pool answers 403. Credentials and health are preserved; already-sent turns are not cancelled."],
    usage: "ocx account pause <provider> <account-id|alias|main> [--json]" }),
  account("account resume", "Return a paused account to a Codex, Anthropic, generic OAuth or API-key pool.", {
    mutates: true, json: "envelope",
    routes: [get("/api/codex-auth/accounts"), put("/api/codex-auth/accounts/pause"), get("/api/oauth/accounts"), put("/api/oauth/accounts/pause"), get("/api/providers/keys"),
      put("/api/providers/keys/pause")],
    flags: [toggle("--if-healthy", "Resume only after a fresh account-bound health read succeeds; Codex and Anthropic pools."), jsonFlag("Emit the resume result as JSON.")],
    usage: "ocx account resume <provider> <account-id|alias|main> [--if-healthy] [--json]", details: [] }),
  account("account pause-exhausted", "Pause every Codex account whose quota is spent.", {
    mutates: true, json: "envelope", routes: [put("/api/codex-auth/accounts/pause-exhausted")],
    flags: [jsonFlag("Emit paused ids and the checked/failed counts as JSON.")],
    details: ["Only Codex account pools are supported. Refreshes quota and may partially fail; nonzero failedAccountCount exits 1 and sets ok:false."],
    usage: "ocx account pause-exhausted <provider> [--json]" }),
  account("account routes", "Read, replace, or clear Anthropic OAuth model account routes.", {
    mutates: true, json: "payload", routes: [get("/api/pool/settings"), put("/api/pool/settings")],
    flags: [text("--file", "Read a bounded JSON route array from a local file."), toggle("--clear", "Remove the stored routes."),
      jsonFlag("Emit the unified settings response as JSON.")],
    details: ["Both Anthropic instances are supported. Omitted --file/--clear reads. --clear sends routes:null; file and clear are mutually exclusive. The local JSON file must be a regular file of at most 64 KiB; the server validates its route array."],
    usage: "ocx account routes <anthropic|anthropic2> [--file <json-file>|--clear] [--json]" }),
  account("account auto-switch", "Read or set pool or per-account usage thresholds.", {
    mutates: true, json: "envelope",
    routes: [get("/api/pool/settings"), put("/api/pool/settings"), get("/api/codex-auth/active"), put("/api/codex-auth/auto-switch"), get("/api/oauth/accounts"),
      put("/api/oauth/accounts/auto-switch"), get("/api/codex-auth/accounts")],
    flags: [jsonFlag("Report the threshold settings. For generic OAuth, enabled means the kernel is on and the stored threshold is positive."),
      text("--account", "Per-account scope for openai, anthropic or anthropic2; openai resolves main/exact ID/unambiguous alias from the selected runtime.")],
    details: ["Without --account, OpenAI and generic OAuth use the pool policy. A Remote Link Child can read OpenAI pool status only. Anthropic requires --account. Account status reports the override and effective threshold. Use on for 80, off for 0, inherit to clear, or threshold N for 0–100.",
      "Generic OAuth uses the threshold only for proactive fill-first selection with the pool kernel on. An unset threshold defaults to 80%. A configured threshold does not guarantee an account switch.",
      "New OpenAI policy writes require successful unambiguous roster evidence and never fall back to a raw unresolved selector. These are routing thresholds, not pool enablement or paid-credit permission."],
    usage: "ocx account auto-switch <provider> <status|on|off|threshold <0-100>|inherit> [--account <id>] [--json]" }),
];
