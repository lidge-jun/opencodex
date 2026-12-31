import type { Capability, CapabilityFlag, CapabilityRoute } from "./capability-types";

const get = (path: string): CapabilityRoute => ({ method: "GET", path });
const post = (path: string): CapabilityRoute => ({ method: "POST", path });
const put = (path: string): CapabilityRoute => ({ method: "PUT", path });

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const jsonFlag = (): CapabilityFlag => toggle("--json", "Emit the proxy's answer as JSON.");

const LOCAL_PROXY = "Needs a standalone proxy on this machine that listens on 127.0.0.1 or ::1. A hub, a connected client and a Remote Link Child refuse it.";

type Options = Pick<Capability, "mutates" | "details">
  & Partial<Pick<Capability, "routes" | "flags">>;

function account(path: string, args: string, summary: string, options: Options): Capability {
  const { mutates, routes = [], flags = [], ...help } = options;
  const usage = `ocx ${path} ${args}`;
  return { command: path.split(" "), summary, usage, routes, flags: [...flags, jsonFlag()], mutates, json: "payload", ...help };
}

/** Accounts of providers that keep their sign-ins on the proxy host, one row per action. */
export const PROVIDER_ACCOUNT_CAPABILITIES: readonly Capability[] = [
  account("account codex-app-server list", "[--json]", "List Codex (App Server) accounts with labels and sign-in state.", {
    mutates: false, routes: [get("/api/codex-app-server/accounts")],
    details: [LOCAL_PROXY, "Shows the login address, masked unless privacy.maskEmails is false. Starts no codex process."] }),
  account("account codex-app-server add", "<name> [--label <text>] [--json]", "Add an isolated Codex (App Server) account.", {
    mutates: true, routes: [post("/api/codex-app-server/accounts")], flags: [text("--label", "Optional display label, at most 100 characters.")],
    details: ["Creates a private CODEX_HOME directory and prints the codex login command for it. A person runs that command."] }),
  account("account codex-app-server use", "<name> [--json]", "Select the Codex (App Server) account for new turns.", {
    mutates: true, routes: [post("/api/codex-app-server/accounts")],
    details: ["Takes exactly one name. OpenCodex never rotates or fails over between ChatGPT sign-ins for this provider."] }),
  account("account codex-app-server label", "<name> <text|-> [--json]", "Set or clear the display label of a Codex (App Server) account.", {
    mutates: true, routes: [post("/api/codex-app-server/accounts")], details: ["- clears the label."] }),
  account("account codex-app-server remove", "<name> --yes [--json]", "Delete a Codex (App Server) account and its sign-in.", {
    mutates: true, routes: [get("/api/codex-app-server/accounts"), post("/api/codex-app-server/accounts")],
    flags: [{ name: "--yes", value: "boolean", required: true, summary: "Confirm deleting the account's sign-in and files." }],
    details: ["Reads the list first; an unknown name exits 4 and nothing is sent."] }),
  account("account codex-app-server quota", "[name] [--json]", "Read the quota of one Codex (App Server) account without a model turn.", {
    mutates: false, routes: [get("/api/codex-app-server/quota")],
    details: ["Without a name it reads the selected account. Starts the codex CLI briefly. A sign-in or eligibility problem is reported as the status and exits 0."] }),
  account("account grok-acp list", "[--json]", "List Grok Build (ACP) accounts with labels and sign-in state.", {
    mutates: false, routes: [get("/api/grok-acp/accounts")], details: [LOCAL_PROXY, "Also shows where rows of the deprecated cursor-acp provider belong."] }),
  account("account grok-acp add", "<name> [--label <text>] [--json]", "Add an isolated Grok Build (ACP) account.", {
    mutates: true, routes: [post("/api/grok-acp/accounts")], flags: [text("--label", "Optional display label, at most 100 characters.")],
    details: ["Creates a private GROK_HOME directory and prints the grok login command for it. A person runs that command."] }),
  account("account grok-acp use", "<name|default> [--json]", "Select the Grok Build (ACP) account for new turns.", {
    mutates: true, routes: [post("/api/grok-acp/accounts")], details: ["A named account must be signed in first. default is the grok sign-in of this machine."] }),
  account("account grok-acp label", "<name|default> <text|-> [--json]", "Set or clear the display label of a Grok Build (ACP) account.", {
    mutates: true, routes: [post("/api/grok-acp/accounts")], details: ["- clears the label."] }),
  account("account grok-acp remove", "<name> --yes [--json]", "Delete a Grok Build (ACP) account and its sign-in.", {
    mutates: true, routes: [get("/api/grok-acp/accounts"), post("/api/grok-acp/accounts")],
    flags: [{ name: "--yes", value: "boolean", required: true, summary: "Confirm deleting the account's sign-in and files." }],
    details: ["Reads the list first; an unknown name exits 4 and nothing is sent."] }),
  account("account grok-acp quota", "[name|default] [--json]", "Read the quota of one Grok Build (ACP) account without a model turn.", {
    mutates: false, routes: [get("/api/grok-acp/quota")],
    details: ["Without a name it reads the selected account. Starts the grok CLI briefly. A sign-in or eligibility problem is reported as the status and exits 0."] }),
  account("account grok-legacy-oauth status", "[--flow <flow-id>] [--json]", "Show xAI Grok (Legacy OAuth) accounts and the running device sign-in.", {
    mutates: false, routes: [get("/api/grok-legacy-oauth/login")], flags: [text("--flow", "Sign-in to read; defaults to the newest one.")],
    details: ["A pending sign-in includes its URL and code, which are human handoff material."] }),
  account("account grok-legacy-oauth login", "[--id <account-id>] [--add-account <on|off>] [--no-wait] [--json]", "Sign in to xAI Grok (Legacy OAuth) with a device code.", {
    mutates: true, routes: [post("/api/grok-legacy-oauth/login"), get("/api/grok-legacy-oauth/login")],
    flags: [text("--id", "Sign in to this existing account again."),
      text("--add-account", "on (default) keeps saved accounts that have no account ID; off lets this sign-in replace them. Not with --id."),
      toggle("--no-wait", "Return after printing the URL and code. Required with --json.")],
    details: ["A person confirms the code in a browser. Keep the URL and code out of agent transcripts. ocx account login grok-legacy-oauth starts the same sign-in through the generic route."] }),
  account("account grok-legacy-oauth cancel", "[--flow <flow-id>] [--json]", "Cancel a running xAI Grok (Legacy OAuth) sign-in or dismiss a failed one.", {
    mutates: true, routes: [post("/api/grok-legacy-oauth/login")], flags: [text("--flow", "Sign-in to cancel; defaults to the newest one.")],
    details: ["cancelled is false when no matching sign-in was running."] }),
  account("account grok-legacy-oauth quota", "[--id <account-id>] [--no-monthly-fallback] [--json]", "Read xAI Grok (Legacy OAuth) billing credits without a model turn.", {
    mutates: false, routes: [get("/api/grok-legacy-oauth/quota")],
    flags: [text("--id", "Account to read; defaults to the active one."), toggle("--no-monthly-fallback", "Report only weekly credits.")],
    details: ["An account in Legacy Privacy Mode is reported as not eligible with terminal set to true, and exits 0."] }),
  account("account claude-cli list", "[--json]", "List Claude Code (SDK) accounts with identity, last quota, cooldowns and pool settings.", {
    mutates: false, routes: [get("/api/claude-cli/accounts")], details: [LOCAL_PROXY] }),
  account("account claude-cli add", "[name] [--label <text>] [--json]", "Add a Claude Code (SDK) account.", {
    mutates: true, routes: [post("/api/claude-cli/accounts")], flags: [text("--label", "Optional display label, at most 64 characters.")],
    details: ["Without a name the account is called account-2, account-3 and so on. Prints the sign-in command, which a person runs."] }),
  account("account claude-cli use", "<name|default> [--json]", "Select the Claude Code (SDK) account the pool starts from.", {
    mutates: true, routes: [post("/api/claude-cli/accounts")] }),
  account("account claude-cli label", "<name|default> <text|-> [--json]", "Set or clear the display label of a Claude Code (SDK) account.", {
    mutates: true, routes: [get("/api/claude-cli/accounts"), put("/api/claude-cli/accounts/settings")],
    details: ["- clears the label. An unknown name exits 4 and nothing is saved."] }),
  account("account claude-cli remove", "<name> --yes [--json]", "Delete a Claude Code (SDK) account with its sign-in and transcripts.", {
    mutates: true, routes: [get("/api/claude-cli/accounts"), { method: "DELETE", path: "/api/claude-cli/accounts" }],
    flags: [{ name: "--yes", value: "boolean", required: true, summary: "Confirm deleting the account's sign-in and files." }],
    details: ["Refused with exit 5 while the account serves requests or while a pinned pool uses it."] }),
  account("account claude-cli refresh-quota", "[name|default] [--json]", "Read identity and quota of one or every Claude Code (SDK) account without a model turn.", {
    mutates: true, routes: [post("/api/claude-cli/accounts/refresh-quota")],
    details: ["A successful reading also clears the account's cooldown. A sign-in problem is reported as the status and exits 0."] }),
  account("account claude-cli settings",
    "[--strategy <sticky-cache|round-robin|least-used|pinned>] [--delegation-mode <open|local-interactive-only>] [--auto-quota-probe <on|off>] [--json]",
    "Read or change the Claude Code (SDK) pool strategy, delegation and automatic quota checks.", {
    mutates: true, routes: [get("/api/claude-cli/accounts"), put("/api/claude-cli/accounts/settings")],
    flags: [text("--strategy", "sticky-cache, round-robin, least-used or pinned."),
      text("--delegation-mode", "open, or local-interactive-only to refuse subagents, combos and remote callers."), text("--auto-quota-probe", "on or off.")],
    details: ["Without an option it reads. OCX_CLAUDE_CLI_DELEGATION overrides the saved delegation mode."] }),
  account("account vibe-acp list", "[--json]", "List Mistral Vibe (ACP) accounts with sign-in state, cooldowns and pool settings.", {
    mutates: false, routes: [get("/api/vibe-acp/accounts")], details: [LOCAL_PROXY] }),
  account("account vibe-acp add", "[--label <text>] [--json]", "Add a Mistral Vibe (ACP) account.", {
    mutates: true, routes: [post("/api/vibe-acp/accounts")], flags: [text("--label", "Optional display label, at most 64 characters.")],
    details: ["The name comes from the label, or is account-2, account-3 and so on. Prints the sign-in command, which a person runs."] }),
  account("account vibe-acp use", "<name|default> [--json]", "Select the Mistral Vibe (ACP) account the pool starts from.", {
    mutates: true, routes: [post("/api/vibe-acp/accounts")], details: ["Refused with exit 5 while the pool is pinned to another account."] }),
  account("account vibe-acp label", "<name|default> <text|-> [--json]", "Set or clear the display label of a Mistral Vibe (ACP) account.", {
    mutates: true, routes: [post("/api/vibe-acp/accounts")], details: ["- clears the label."] }),
  account("account vibe-acp clear-cooldown", "<name|default> [--json]", "Lift the rate-limit cooldown of a Mistral Vibe (ACP) account.", {
    mutates: true, routes: [post("/api/vibe-acp/accounts")] }),
  account("account vibe-acp remove", "<name> --yes [--json]", "Delete a Mistral Vibe (ACP) account and its sign-in.", {
    mutates: true, routes: [get("/api/vibe-acp/accounts"), post("/api/vibe-acp/accounts")],
    flags: [{ name: "--yes", value: "boolean", required: true, summary: "Confirm deleting the account's sign-in and files." }],
    details: ["Removing the pinned account returns the pool to sticky-cache."] }),
  account("account vibe-acp settings",
    "[--strategy <sticky-cache|round-robin|least-used|pinned>] [--pinned-profile <name|default|->] [--restrict-to-local-interactive <on|off>] [--json]",
    "Read or change the Mistral Vibe (ACP) pool strategy, pinned account and delegation.", {
    mutates: true, routes: [get("/api/vibe-acp/settings"), put("/api/vibe-acp/settings")],
    flags: [text("--strategy", "sticky-cache, round-robin, least-used or pinned."), text("--pinned-profile", "Account the pinned strategy uses; - clears it."),
      text("--restrict-to-local-interactive", "on refuses subagents, combos and remote callers; off allows them.")],
    details: ["Without an option it reads. OCX_VIBE_ACP_DELEGATION overrides the saved delegation setting."] }),
];
