import type { Capability, CapabilityFlag, CapabilityRoute } from "./capability-types";

const get = (path: string): CapabilityRoute => ({ method: "GET", path });
const post = (path: string): CapabilityRoute => ({ method: "POST", path });
const put = (path: string): CapabilityRoute => ({ method: "PUT", path });
const remove = (path: string): CapabilityRoute => ({ method: "DELETE", path });

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const numeric = (name: string, summary: string): CapabilityFlag => ({ name, value: "number", summary });
const jsonFlag = (summary = "Emit the validated task result as one JSON document."): CapabilityFlag => toggle("--json", summary);

type Options = Pick<Capability, "mutates" | "json" | "details">
  & Partial<Pick<Capability, "routes" | "flags">>;

function operation(path: string, args: string, summary: string, options: Options): Capability {
  const { mutates, json, routes = [], flags = [], ...help } = options;
  const usage = `ocx ${path} ${args}`;
  return { command: path.split(" "), summary, usage, routes, flags, mutates, json, ...help };
}

/** Account pool operations and physical native-login profiles have separate owners. */
export const ACCOUNT_CAPABILITIES: readonly Capability[] = [
  operation("account reset-affinity", "<anthropic|anthropic2> [--json]", "Confirm a provider-wide Anthropic session-affinity reset.", {
    mutates: true, json: "envelope", routes: [put("/api/oauth/accounts/affinity-reset")], flags: [jsonFlag("Emit the confirmed reset or failure receipt.")],
    details: ["Clears all provider session bindings, including bindings formed after an earlier failed reset. Works with an empty roster; never selects or resumes an account. Sends once and requires an explicit durable confirmation."] }),
  operation("account preserve-signed-in", "openai [on|off|status] [--apply-to-bound] [--json]", "Prefer other Codex identities and reserve the native sign-in as fallback.", {
    mutates: true, json: "payload", routes: [get("/api/codex-auth/preserve-signed-in"), put("/api/codex-auth/preserve-signed-in")],
    flags: [toggle("--apply-to-bound", "With on, release protected bindings and pins for the next request."),
      jsonFlag("Emit affected entries, next unbound choice and pin/binding semantics.")],
    details: ["Default/status reads. Custom priorities are preserved. Bound threads and manual pins remain unless explicitly released. Exact-account models override the preference. Fallback can spend signed-in quota; linked pause excludes it instead."] }),

  operation("logout", "<provider> [--live] [--json]", "Remove the active stored OAuth credential for a provider locally.", {
    mutates: true, json: "envelope", routes: [post("/api/oauth/logout")],
    flags: [toggle("--live", "Use the selected public-OAuth runtime logout; no local credential fallback."), jsonFlag()],
    details: ["No-live retains atomic local removed/not-found results and exits0/4. Live sends one provider-level OAuth logout and reports only its success receipt, not removed:true or global sign-out.",
      "Live does not sign out Codex/native-main. Target/argument failure never causes local credential removal."] }),

  operation("account current", "<provider> [--json]", "Read the active account or API key for a provider.", {
    mutates: false, json: "envelope", routes: [get("/api/codex-auth/accounts"), get("/api/codex-auth/active"), get("/api/oauth/accounts"), get("/api/providers/keys")],
    flags: [jsonFlag("Emit provider, type, activeId and the projected account.")],
    details: ["Uses the live route for the configured account family; this does not report the physical native-main profile."] }),
  operation("account use", "<provider> <account-or-key-id|alias|main|auto> [--json]", "Select a provider's pool account or API key.", {
    mutates: true, json: "envelope",
    routes: [get("/api/codex-auth/accounts"), get("/api/codex-auth/active"), put("/api/codex-auth/active"), put("/api/oauth/accounts/active"), put("/api/providers/keys/active")],
    flags: [jsonFlag("Emit the selection receipt, including pin-drain information when present.")],
    details: ["Codex resolves IDs and aliases before reserved words; an account actually named auto wins. account clear openai always clears. OAuth and API-key selection pass the ID directly. This does not switch the physical Codex App login."] }),
  operation("account clear", "<provider> [--json]", "Clear a Codex pool's manual account selection pin.", {
    mutates: true, json: "envelope", routes: [put("/api/codex-auth/active")], flags: [jsonFlag("Emit the clear receipt.")],
    details: ["Only Codex account pools are supported; other families are refused. Sends accountId:null without interpreting auto as an account ID."] }),
  operation("account alias", "<provider> <account-or-key-id|alias> <display-name|-> [--json]", "Set or clear an account's display alias.", {
    mutates: true, json: "envelope",
    routes: [get("/api/codex-auth/accounts"), put("/api/codex-auth/accounts/alias"), put("/api/oauth/accounts/alias"), put("/api/providers/keys/alias")],
    flags: [jsonFlag("Emit the applied alias, or null after clearing.")],
    details: ["- clears with an empty string. Codex resolves existing aliases; other families take an ID. Native main cannot be renamed; aliases are at most 80 printable characters. rename is an existing command alias."] }),
  operation("account priority", "<provider> <account-id|alias|main> [<-100..100|first|earlier|normal|later|last|reset>] [--json]",
    "Read or change Codex or Anthropic OAuth account selection order.", {
    mutates: true, json: "envelope",
    routes: [get("/api/codex-auth/accounts"), get("/api/codex-auth/active"), put("/api/codex-auth/accounts/priority"), get("/api/oauth/accounts"),
      put("/api/oauth/accounts/priority")],
    flags: [jsonFlag("Emit the normalized priority and named preset.")],
    details: ["Codex and Anthropic OAuth pools support selection order. Omitting the value reads; reset sends null. Every Codex write releases any manual pin, even if the value is unchanged; running threads retain their account until drained."] }),
  operation("account clear-cooldown", "<provider> <account-id|alias|main> [--json]", "Lift an operator-clearable Codex or Anthropic account cooldown.", {
    mutates: true, json: "envelope",
    routes: [get("/api/codex-auth/accounts"), get("/api/oauth/accounts"), post("/api/codex-auth/accounts/clear-cooldown"), post("/api/oauth/accounts/clear-cooldown")],
    flags: [jsonFlag("Emit whether a cooldown was actually cleared.")],
    details: ["Other provider families are refused. Resolves Codex or Anthropic account aliases before writing."] }),
  operation("account remove", "<provider> <account-or-key-id|alias> --yes [--json]", "Remove a pool account or provider API key with explicit confirmation.", {
    mutates: true, json: "envelope",
    routes: [get("/api/codex-auth/accounts"), get("/api/codex-auth/active"), get("/api/oauth/accounts"), get("/api/providers/keys"), remove("/api/codex-auth/accounts"),
      remove("/api/oauth/accounts"), remove("/api/providers/keys")],
    flags: [{ name: "--yes", value: "boolean", required: true, summary: "Confirm account/key deletion." }, jsonFlag("Emit removal and promoted-account information.")],
    details: ["Native main removal is refused. Reads the account family before and after deletion; a failed post-delete read means deletion may have succeeded. Only Codex resolves aliases here."] }),
  operation("account add-key", "<provider> [--label <label>] [--json]", "Import an existing provider API key from a human-controlled stdin source.", {
    mutates: true, json: "envelope", routes: [post("/api/providers/keys")],
    flags: [text("--label", "Optional label for the imported key."), jsonFlag("Emit a redacted receipt containing the key ID, never the key.")],
    details: ["API-key providers only. Requires non-TTY stdin and reads one secret line; never put plaintext keys in command arguments or agent transcripts. This imports an upstream credential, not an OpenCodex access-key creation workflow."] }),
  operation("account probe", "google-antigravity [<account-id|alias>] [--json]", "Test stored accounts one by one with their own tokens, read-only.", {
    mutates: false, json: "payload", routes: [get("/api/oauth/accounts"), post("/api/oauth/accounts/probe")],
    flags: [jsonFlag("Emit per-account status, HTTP code, reason and quota windows.")],
    details: ["Statuses: ok, paused, token_expired, suspended, verification_required, rate_limited, permission_denied, error. Sends one retrieveUserQuotaSummary request per account with its stored token; paused accounts are skipped without a request, and expired tokens are reported, never refreshed. Only google-antigravity is supported."] }),
  operation("account import", "google-antigravity --format cockpit-tools (--file <path>|--stdin) [--accept-antigravity-risk] [--json]",
    "Import Google Antigravity accounts from a bounded Cockpit Tools document.", {
    mutates: true, json: "envelope", routes: [post("/api/oauth/accounts/import")],
    flags: [{ name: "--format", value: "string", required: true, summary: "Only cockpit-tools is supported." }, text("--file", "Bounded source document; exclusive with --stdin."),
      toggle("--stdin", "Read the document from non-TTY stdin."),
      toggle("--accept-antigravity-risk", "Accept the Google account-ban risk without the y/N prompt; required with --stdin."),
      jsonFlag("Emit sanitized per-record import outcomes.")],
    details: ["Human-controlled credential handoff: choose exactly one source. Unsupported providers/formats are refused before source I/O. Partial failures or unsupported records return nonzero; do not echo the document.",
      "Prints the Antigravity account-ban warning before reading the source; --file on a terminal asks y/N, otherwise --accept-antigravity-risk is required. Agent-driven runs are refused even with the flag (AGENTS_INSTALL.md)."] }),
  operation("account reauth", "<provider> [--id <account-id>] [--device] [--code -] [--no-wait] [--open-browser <on|off>] [--json]",
    "Reauthenticate a provider account through the existing login flow.", {
    mutates: true, json: "payload",
    routes: [post("/api/codex-auth/login"), get("/api/codex-auth/login-status"), post("/api/codex-auth/login/code"), post("/api/oauth/login"), get("/api/oauth/status"),
      post("/api/oauth/login/code")],
    flags: [text("--id", "Account identity to reauthenticate."),
      toggle("--device", "Codex device login or xAI device authorization; a no-op for already-device-native kimi, nous and github-copilot."),
      text("--code", "Use - to read the short-lived authorization code from stdin."), toggle("--no-wait", "Return after starting the flow."),
      jsonFlag("Emit login instructions or completion state; xAI --device requires --no-wait."),
      text("--open-browser", "on or off for browser-capable login; rejected for explicit/native device flows.")],
    details: ["Alias of account login with --reauth. openai, codex and chatgpt address the pool; native main uses account main reauth. Human completes authorization; keep returned login material out of transcripts. Kiro --method cannot be combined with reauth.",
      "Explicit add-account is incompatible with reauth. Browser preference is accepted only by browser-capable flows; device verification remains manual."] }),
  operation("account code", "<provider> [--flow <flow-id>] [--code -] [--json]", "Submit a login redirect or authorization code from stdin.", {
    mutates: true, json: "payload", routes: [post("/api/codex-auth/login/code"), post("/api/oauth/login/code")],
    flags: [text("--flow", "Required for openai, codex or chatgpt pool flows."), text("--code", "Use - for stdin; omission also reads stdin."),
      jsonFlag("Emit submission receipt.")],
    details: ["A short-lived credential is a human handoff. Legacy positional/argv code input exists but warns about exposure; use stdin and never echo it."] }),
  operation("account cancel", "<provider> [--flow <flow-id>] [--json]", "Cancel a pending account login flow.", {
    mutates: true, json: "payload", routes: [post("/api/codex-auth/login/cancel"), post("/api/oauth/login/cancel")],
    flags: [text("--flow", "Required for Codex; selects a native Kiro or xAI flow when supplied."), jsonFlag("Emit cancellation receipt.")],
    details: ["Codex cancellation sends flowId. Other providers send provider; Kiro and xAI additionally forward a supplied flowId."] }),
  operation("account reset-credits", "<account-id|main> [--confirm-account] [--json]", "Inspect Codex reset credits. Redeem credits in the OCX dashboard.", {
    mutates: false, json: "payload", routes: [get("/api/codex-auth/reset-credits")],
    flags: [toggle("--confirm-account", "Inspect the inventory and require a receipt for its current account."), jsonFlag("Emit reset-credit state or receipt.")],
    details: ["Inspection, including --confirm-account, works with an admin token. To redeem, open Reset Credits for the account in the dashboard."] }),
  operation("account main doctor", "[--json]", "Diagnose native Codex login profile storage and recovery state.", {
    mutates: false, json: "payload", routes: [get("/api/native-main-profiles/doctor")], flags: [jsonFlag("Emit diagnosis; this command also prints JSON by default.")],
    details: ["Reports the physical login in the server's effective CODEX_HOME, independently of pool account selection."] }),
  operation("account main list", "[--json]", "List encrypted native Codex login profiles.", {
    mutates: false, json: "payload", routes: [get("/api/native-main-profiles")], flags: [jsonFlag("Emit public profile metadata, not stored credentials.")],
    details: ["Shows each login address, masked unless privacy.maskEmails is false. The address is omitted when the OS credential store or the stored login cannot be read."] }),
  operation("account main register", "[label] [--json]", "Register the current physical Codex login as an encrypted profile.", {
    mutates: true, json: "payload", routes: [post("/api/native-main-profiles/register")], flags: [jsonFlag("Emit the registration receipt.")],
    details: ["Captures the current login in the effective CODEX_HOME; it does not start a new login or select a pool account.",
      "Without a label a new profile is named account-N and a registered one keeps its label. The receipt carries the login address, masked unless privacy.maskEmails is false."] }),
  operation("account main add", "[label]", "Add a native login profile through a human-operated official Codex login.", {
    mutates: true, json: "none",
    routes: [post("/api/native-main-profiles/stage"), post("/api/native-main-profiles/stage/heartbeat"), post("/api/native-main-profiles/stage/finish"),
      post("/api/native-main-profiles/stage/cancel")],
    details: ["Without a label the profile is named account-N, using the next free number.",
      "Human handoff: runs official Codex login locally in the server-provided restricted staging home, maintains a writer lease and encrypts the result. No --json, --yes or --rollback mode. Cleanup failure requires account main doctor; never expose writer tokens or credential files."] }),
  operation("account main reauth status", "--flow <id> [--json]", "Read an existing same-identity native-main reauthentication flow.", {
    mutates: false, json: "payload", routes: [get("/api/codex-auth/main/reauth-device")],
    flags: [{ name: "--flow", value: "string", required: true, summary: "Flow ID returned by the human-started reauthentication." },
      jsonFlag("Emit flow state; pending state may include human login material.")] }),
  operation("account main reauth cancel", "--flow <id> [--json]", "Cancel a native-main reauthentication flow.", {
    mutates: true, json: "payload", routes: [remove("/api/codex-auth/main/reauth-device")],
    flags: [{ name: "--flow", value: "string", required: true, summary: "Flow ID to cancel." }, jsonFlag("Emit cancellation state.")] }),
  operation("account main switch", "<profile-id-or-label> --yes [--json]", "Switch the physical Codex App/CLI login to a registered profile.", {
    mutates: true, json: "payload", routes: [post("/api/native-main-profiles/switch")],
    flags: [{ name: "--yes", value: "boolean", required: true, summary: "Confirm the operator has closed Codex App/CLI." }, jsonFlag("Emit the native-login switch receipt.")],
    details: ["Changes the effective CODEX_HOME login, independently of account use openai. The operator must stop Codex first and restart it afterwards; no automatic restart is performed."] }),
  operation("account main recover", "[--rollback --yes] [--json]", "Recover an interrupted native-login profile transaction.", {
    mutates: true, json: "payload", routes: [post("/api/native-main-profiles/recover")],
    flags: [toggle("--rollback", "Restore the previous login; requires --yes."), toggle("--yes", "Confirm Codex App/CLI is stopped for rollback."),
      jsonFlag("Emit recovery outcome.")],
    details: ["Even without --rollback this calls recovery with rollback:false; it is not the doctor read. Rollback writes the native login only after explicit confirmation."] }),
  { command: ["account", "pool"],
    usage: "ocx account pool <provider> [--enabled <on|off>] [--threshold <0-100>] [--strategy <name>] [--sticky <1-100>] [--quota-window <five-hour|weekly|max-utilization>] [--native-messages on|off] [--max-concurrent-per-account 1-100|clear] [--cache-affinity auto|session|turn|off] [--failover-threshold 0-20] [--json]",
    summary: "Read or edit the selected runtime's supported pool policy fields.", routes: [get("/api/pool/settings"), put("/api/pool/settings")],
    flags: [text("--enabled", "Stored pool preference; unsupported for Codex. Independent of threshold 0."), numeric("--threshold", "Auto-switch threshold 0–100."),
      text("--strategy", "Use a strategy supported by this provider kind; preserve-long-quota is Codex only, reset-first is Codex or generic OAuth, reset-near-weighted is Codex or Anthropic, and least-loaded is Kiro."),
      numeric("--sticky", "Sticky limit 1–100."), text("--quota-window", "Anthropic only: five-hour, weekly or max-utilization."),
      text("--native-messages", "Anthropic native Messages preference, on or off."),
      text("--max-concurrent-per-account", "Kiro OAuth concurrent requests per account, 1–100 or clear."),
      text("--cache-affinity", "API-key pool affinity, auto, session, turn or off."),
      numeric("--failover-threshold", "Codex consecutive transient failures, 0–20. Default 3, 0 disables."), jsonFlag()],
    mutates: true, json: "envelope",
    details: ["Checks supported fields before one narrow PUT and confirms the saved values with a fresh GET. Codex advertises failover through a numeric upstreamFailoverThreshold. Null/unsupported, stored/effective and generic inert policy stay distinct; disabling does not promise that reactive 429 rotation stops.",
      "No local classification/defaults are round-tripped into the live target; supported-field reads are not CAS."] },
  { command: ["account", "use-remaining"], usage: "ocx account use-remaining openai <id|alias|main> <on|off|status> [--json]",
    summary: "Choose whether one Codex account keeps using its remaining included quota.",
    routes: [get("/api/codex-auth/accounts"), get("/api/codex-auth/accounts/use-remaining"), put("/api/codex-auth/accounts/use-remaining")],
    flags: [jsonFlag("Emit the validated account policy.")], mutates: true, json: "envelope",
    details: ["On disables proactive usage switching for the selected account and raises main-account protection to 100%. Off restores the configured thresholds.",
      "This is a persistent preference, not account selection. Pause, reauthentication, cooldown, entitlement and paid-credit policy still apply."] },
  { command: ["account", "credits"], usage: "ocx account credits openai <id|alias|main> <on|off> [--json]; ocx account credits openai --all <on|off> [--json]",
    summary: "Explicitly opt one or all current Codex accounts into paid credits after quota limits.",
    routes: [get("/api/codex-auth/accounts"), put("/api/codex-auth/accounts/credits")],
    flags: [toggle("--all", "Exclusive with one account selector. On covers current selectable accounts plus main; off clears the opt-in set."), jsonFlag()],
    mutates: true, json: "envelope",
    details: ["Requires explicit operator on/off intent. Showing credit balances does not grant paid-use permission; no login/quota failure auto-enables it.",
      "One/all shapes are exclusive. Strict selected-runtime account resolution refuses ambiguity/unavailable roster; the response owns the applied set. It never consumes a reset grant."] },
  { command: ["account", "quota-activation"], usage: "ocx account quota-activation openai <id|alias|main> --window <fiveHour|weekly> <on|off> [--json]",
    summary: "Enable or disable a Codex account window's automatic quota refresh policy.", routes: [get("/api/codex-auth/accounts"), put("/api/settings")],
    flags: [{ name: "--window", value: "string", summary: "fiveHour or weekly; these spellings differ from pool quota-window.", required: true }, jsonFlag()],
    mutates: true, json: "envelope",
    details: ["Writes only the selected account/window mutation, preserving siblings. Enabling an unavailable window returns conflict; disabling remains allowed.",
      "The server may schedule a quota refresh. This does not redeem a reset grant or opt into paid credits."] },
  { command: ["account", "anthropic-reset-grants"], usage: "ocx account anthropic-reset-grants [account-id] [--provider anthropic|anthropic2] [--json]",
    summary: "Read Anthropic reset-grant eligibility and pending status without consuming a grant.", routes: [get("/api/anthropic/reset-grants")],
    flags: [text("--provider", "Anthropic OAuth instance: anthropic or anthropic2; omission keeps the legacy Anthropic pool."), jsonFlag()], mutates: false,
    json: "envelope",
    details: ["Optional identity is the exact Anthropic account ID. Omission delegates active/fallback account choice to the server, not the Codex alias resolver.",
      "This GET can refresh access/status information upstream. Empty grants, unavailable status, pending operation and unavailable journal remain distinct. Consume remains a GUI-session-only human handoff; no session acquisition or retry is performed."] },
];
