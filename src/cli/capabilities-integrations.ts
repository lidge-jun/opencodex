import type { Capability, CapabilityFlag, CapabilityRoute } from "./capability-types";

const get = (path: string): CapabilityRoute => ({ method: "GET", path });
const post = (path: string): CapabilityRoute => ({ method: "POST", path });
const put = (path: string): CapabilityRoute => ({ method: "PUT", path });
const remove = (path: string): CapabilityRoute => ({ method: "DELETE", path });

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const jsonFlag = (summary = "Emit the result as JSON."): CapabilityFlag => toggle("--json", summary);

const GROK_DETAILS = [
  "integration grok is an alias of grok; show aliases status. Saving selection and applying the saved fence are separate actions.",
  "Apply receipts can report changed or skippedReason; success is not a guarantee of a changed client file.",
];

type Options = Pick<Capability, "mutates" | "json" | "details">
  & Partial<Pick<Capability, "routes" | "flags">>;

function integration(path: string, args: string, summary: string, options: Options): Capability {
  const { mutates, json, routes = [], flags = [jsonFlag()], ...help } = options;
  const usage = `ocx ${path} ${args}`;
  return { command: path.split(" "), usage, summary, routes, flags, mutates, json, ...help };
}

export const INTEGRATION_CAPABILITIES: readonly Capability[] = [
  integration("chatgpt skydive",
    "(--model <id> | --follow-model) --cert <pem> --key <pem> --token-file <path> [--port <port>] [--worker-dir <absolute-path>] [--control]",
    "Serve an experimental loopback Skydive engine for a compatible client on macOS or Linux.", {
    mutates: true, json: "none",
    flags: [text("--model", "Pin a vision model instead of following the saved selection."),
      toggle("--follow-model", "Read the saved Skydive model for each new request."),
      { name: "--cert", value: "string", required: true, summary: "Local HTTPS certificate file." },
      { name: "--key", value: "string", required: true, summary: "Local HTTPS private key file." },
      { name: "--token-file", value: "string", required: true, summary: "Dedicated random engine bearer file." },
      { name: "--port", value: "number", summary: "Listener port, default 10101." },
      text("--worker-dir", "Absolute path to a trusted native/skydive checkout with its .venv."),
      toggle("--control", "Allow one pointer move or click per request.")],
    details: ["Requires a running local proxy. No automatic Skydive registration. The selected provider receives an image for each text request."] }),
  { command: ["chatgpt", "skydive", "list"], usage: "ocx chatgpt skydive list", routes: [], flags: [], mutates: false, json: "none",
    summary: "List public OpenCodex IDs advertising image input and the saved selection." },
  integration("chatgpt skydive set", "<id>", "Save a listed vision model for Skydive in this OpenCodex home.", {
    mutates: true, json: "none", flags: [] }),
  integration("chatgpt skydive ask", "(--image <file> | --screen) [--model <id>] [--worker-dir <absolute-path>] <prompt>",
    "Send one image and prompt through OpenCodex without a WebRTC client.", {
    mutates: true, json: "none",
    flags: [text("--image", "Send one saved image."), toggle("--screen", "Send one primary screen capture on macOS."),
      text("--model", "Override the saved choice for this request only."),
      text("--worker-dir", "Absolute path to a trusted native/skydive worker.")],
    details: ["The selected provider receives the image and prompt and may charge for them."] }),

  integration("grok status", "[--json]", "Read Grok model fence state and catalog.", {
    mutates: false, json: "payload", routes: [get("/api/grok")], details: [...GROK_DETAILS] }),
  integration("grok set", "<model,model...> [--json]", "Replace the excluded Grok model list.", {
    mutates: true, json: "payload", routes: [put("/api/grok/selection")], details: [...GROK_DETAILS] }),
  integration("grok exclude", "<model,model...> [--json]", "Add models to the Grok exclusion list.", {
    mutates: true, json: "payload", routes: [get("/api/grok"), put("/api/grok/selection")], details: [...GROK_DETAILS] }),
  integration("grok include", "<model,model...> [--json]", "Remove models from the Grok exclusion list.", {
    mutates: true, json: "payload", routes: [get("/api/grok"), put("/api/grok/selection")], details: [...GROK_DETAILS] }),
  integration("grok clear", "[--json]", "Clear Grok exclusions.", {
    mutates: true, json: "payload", routes: [put("/api/grok/selection")], details: [...GROK_DETAILS] }),
  integration("grok apply", "[--json]", "Apply the saved Grok model fence.", {
    mutates: true, json: "payload", routes: [post("/api/grok/apply")], details: [...GROK_DETAILS] }),

  integration("integration client status", "[--client <id>] [--profile <id>] [--json]", "Read all file integrations, one client or an Aside profile.", {
    mutates: false, json: "payload",
    routes: [get("/api/client-integrations"), get("/api/client-integrations/{clientId}"), get("/api/client-integrations/aside/profiles"),
      get("/api/client-integrations/aside/profiles/{profileId}")],
    flags: [text("--client", "File integration ID; aside selects its profiles."),
      text("--profile", "Aside account ID with --client aside, or Hermes profile name with --client hermes."), jsonFlag()],
    details: ["show and list alias status; omitted Aside profile means the aggregate profile collection.",
      "ocx client status <client> prints the same payload and also reads the native, gateway and Cursor clients."] }),
  integration("integration client history", "[--client <id>] [--profile <id>] [--json]", "Read integration rollback history and snapshot availability.", {
    mutates: false, json: "payload",
    routes: [get("/api/client-integrations/journal"), get("/api/client-integrations/aside/profiles/journal"), get("/api/client-integrations/aside/profiles/{profileId}/journal")],
    flags: [text("--client", "File integration ID; aside selects its profiles."),
      text("--profile", "Aside account ID with --client aside, or Hermes profile name with --client hermes."), jsonFlag()],
    details: ["journal is an alias. Ordinary client filtering uses ?client=; expired snapshots remain visibly expired."] }),
  integration("integration client enable",
    "--client <id> [--profile <id>] [--overwrite-conflict] [--plan-fingerprint <token>] [--model-names <alias|routed>] [--reasoning-default <model=effort> ... | --clear-reasoning-defaults] [--json]",
    "Apply the selected managed file integration.", {
    mutates: true, json: "payload",
    routes: [put("/api/client-integrations/{clientId}"), put("/api/client-integrations/aside/profiles"), put("/api/client-integrations/aside/profiles/{profileId}")],
    flags: [text("--model-names", "Hermes/Command Code apply or overwrite only: alias or routed; omission preserves managed policy."),
      { name: "--client", value: "string", summary: "Explicit file integration ID.", required: true },
      text("--profile", "Aside account ID with --client aside, or Hermes profile name with --client hermes."),
      toggle("--overwrite-conflict", "Explicitly permit replacing a conflicting block."), jsonFlag(),
      text("--plan-fingerprint", "Optional versioned token from a matching preview; stale intent is refused without retry."),
      text("--reasoning-default", "Repeat MODEL=EFFORT to replace the full Droid defaults map; exact model IDs, duplicate keys refused."),
      toggle("--clear-reasoning-defaults", "Droid apply/overwrite only: send an empty map, distinct from omitted inherited defaults.")],
    details: ["A Home-only decision, like the dashboard toggle: once the Home uses route intent the server records it as this Home's override so ocx sync keeps it, and linked Children keep their defaults (ocx route to <client> on|off changes those). On a Child a plain toggle is refused with the Home command. An omitted Aside profile toggles all Aside profiles. Ownership, snapshots, journal and conflict refusals remain server-owned.",
      "Partial Aside failures remain failures after emitting the per-profile result. Never infer permission to overwrite from a refusal.",
      "Bound Aside mutations require one explicit profile. Repeat the exact preview action/profile/options. The token is concurrency evidence, not authorization; stale state requires a new explicit preview.",
      "Droid map omission preserves inheritance; supplied entries replace the full map, clear sends {}. Only Droid apply/overwrite accepts these options."] }),
  integration("integration client disable", "--client <id> [--profile <id>] [--plan-fingerprint <token>] [--json]", "Disable the selected managed file integration.", {
    mutates: true, json: "payload",
    routes: [put("/api/client-integrations/{clientId}"), put("/api/client-integrations/aside/profiles"), put("/api/client-integrations/aside/profiles/{profileId}")],
    flags: [{ name: "--client", value: "string", summary: "Explicit file integration ID.", required: true },
      text("--profile", "Aside account ID with --client aside, or Hermes profile name with --client hermes."), jsonFlag(),
      text("--plan-fingerprint", "Optional versioned token from a matching preview; stale intent is refused without retry.")],
    details: ["A Home-only decision, like the dashboard toggle: once the Home uses route intent the server records it as this Home's override so ocx sync keeps it, and linked Children keep their defaults (ocx route to <client> on|off changes those). On a Child a plain toggle is refused with the Home command. An omitted Aside profile toggles all Aside profiles. Ownership, snapshots, journal and conflict refusals remain server-owned.",
      "Partial Aside failures remain failures after emitting the per-profile result. Never infer permission to overwrite from a refusal.",
      "Bound Aside mutations require one explicit profile. Repeat the exact preview action/profile/options. The token is concurrency evidence, not authorization; stale state requires a new explicit preview."] }),
  integration("integration client restore", "--op <opId> [--client <aside|hermes> --profile <id>] [--confirm-drift] [--preview | --plan-fingerprint <token>] [--json]",
    "Restore a selected rollback operation, retaining drift refusal.", {
    mutates: true, json: "payload",
    routes: [post("/api/client-integrations/restore"), post("/api/client-integrations/aside/profiles/{profileId}/restore"), post("/api/client-integrations/restore/preview"),
      post("/api/client-integrations/aside/profiles/{profileId}/preview")],
    flags: [{ name: "--op", value: "string", summary: "Operation ID.", required: true }, text("--client", "File integration ID; aside selects its profiles."),
      text("--profile", "Aside account ID with --client aside, or Hermes profile name with --client hermes."),
      toggle("--confirm-drift", "Explicitly allow replacing edits made after the snapshot."), jsonFlag(),
      toggle("--preview", "Inspect restoration without mutating; exclusive with a commit fingerprint."),
      text("--plan-fingerprint", "Optional versioned token from a matching preview; stale intent is refused without retry.")],
    details: ["With --client, restore requires --profile, and only aside and hermes accept that selector. No automatic drift confirmation or retry.",
      "Preview preserves exact opId/profile/confirm-drift intent. Generic restore derives the client on the server; the returned plan does not embed opId or complete command input.",
      "A refused or no-op preview is completed inspection, not applied work. A stale bound mutation exits5 with a fixed re-preview hint; no replacement token is automatically adopted."] }),

  integration("commandcode restore", "--op <opId> [--confirm-drift] [--preview | --plan-fingerprint <token>] [--json]",
    "Restore a Command Code rollback operation, retaining client ownership and drift checks.", {
    mutates: true, json: "payload", routes: [post("/api/client-integrations/commandcode/restore"), post("/api/client-integrations/commandcode/restore/preview")],
    flags: [{ name: "--op", value: "string", summary: "Command Code operation ID.", required: true },
      toggle("--confirm-drift", "Explicitly allow replacing edits made after the snapshot."),
      toggle("--preview", "Inspect restoration without mutating; exclusive with a commit fingerprint."),
      text("--plan-fingerprint", "Optional versioned token from a matching preview; stale intent is refused without retry."), jsonFlag()],
    details: ["cmd restore is an alias. --client and --profile are rejected; the dedicated route binds the operation to Command Code.",
      "Older proxies without the dedicated route fail without a generic restore fallback. Redirects are refused.",
      "Preview preserves the operation and drift intent. A stale bound mutation requires a new explicit preview."] }),

  integration("claude config status", "[--json]", "Read effective Claude Code configuration.", {
    mutates: false, json: "payload", routes: [get("/api/claude-code")], details: ["show is an alias; integration claude forwards to the same handler."] }),
  integration("claude config set",
    "[--enabled <on|off>] [--auth-mode <auto|proxy|subscription>] [--system-env <on|off>] [--fast-mode <on|off>] [--auto-context <on|off>] [--compact-window <tokens|default>] [--context-accounting <1m|200k>] [--inject-agents <on|off>] [--native-passthrough <on|off>] [--small-fast-model <id|->] [--model-map <from=to,...|->] [--classifier-model <id|->] [--classifier-fallbacks <id,id|->] [--classifier-stage1 <id|native|->] [--classifier-effort <none|minimal|low|medium|high|xhigh|max|->] [--classifier-stage1-effort <none|minimal|low|medium|high|xhigh|max|->] [--blocked-skills <name,name|->] [--web-model <id|->] [--web-backend <openai|anthropic|xai|gemini|exa|->] [--vision-model <id|->] [--vision-backend <openai|anthropic|->] [--json]; or ocx claude config set --first-party <on|off> [--json]",
    "Change Claude Code settings through the runtime owner.", {
    mutates: true, json: "payload", routes: [get("/api/claude-code"), put("/api/claude-code")],
    flags: [text("--enabled", "on or off."), text("--auth-mode", "auto, proxy or subscription."), text("--system-env", "on or off."), text("--fast-mode", "on or off."),
      text("--auto-context", "on or off."), text("--compact-window", "Positive token count or default to clear."), text("--context-accounting", "1m (default) or 200k."),
      text("--inject-agents", "on or off."), text("--native-passthrough", "on or off; off routes bare Claude models through opencodex instead of Claude Code's own login."),
      text("--small-fast-model", "Model ID; - clears."), text("--model-map", "Comma-separated from=to mappings; - clears."),
      text("--classifier-model", "Auto Mode classifier route (provider/model); - clears."),
      text("--classifier-fallbacks", "Comma-separated fallback classifier routes; - clears."),
      text("--classifier-stage1", "Stage-1 fast-screen route (provider/model or native); - clears."),
      text("--classifier-effort", "Stage-2/default classifier effort (none..max); - clears."),
      text("--classifier-stage1-effort", "Stage-1 classifier effort (none..max); - clears."), text("--blocked-skills", "Comma-separated names; - clears."),
      text("--web-model", "Model ID; - clears."), text("--web-backend", "openai, anthropic, xai, gemini, exa or -."), text("--vision-model", "Model ID; - clears."),
      text("--vision-backend", "openai, anthropic or -."), text("--first-party", "on or off; must be the only setting."), jsonFlag()],
    details: ["At least one setting is required. --first-party must be set alone and writes Claude settings immediately.",
      "--native-passthrough checks support on the running proxy before sending the settings update.",
      "Clear both helper model and backend with - to restore inheritance. Preserve shared_proxy_retained warnings."] }),
  integration("claude remote add", "<host> [--port <remotePort>] [--no-provision] [--json]", "Provision a remote SSH host for 1P Claude intercept and start its reverse tunnel.", {
    mutates: true, json: "payload", routes: [post("/api/claude-remote")],
    flags: [text("--port", "Remote loopback port bound by ssh -R (defaults to local intercept port)."),
      toggle("--no-provision", "Skip remote CA and settings.json provisioning; start reverse tunnel only."), jsonFlag()],
    details: ["Sends only the public intercept CA certificate (never private keys) and refuses to overwrite foreign remote proxy settings."] }),
  integration("claude remote remove", "<host> [--keep-remote-files] [--json]", "Stop a remote SSH host's reverse tunnel and clean up provisioned remote files.", {
    mutates: true, json: "payload", routes: [remove("/api/claude-remote/{host}")],
    flags: [toggle("--keep-remote-files", "Remove from local config and stop the tunnel without modifying remote files."), jsonFlag()],
    details: ["rm is an alias. Only removes OpenCodex-owned remote env entries and restores the saved NO_PROXY receipt."] }),
  integration("claude remote list", "[--json]", "List configured SSH remote Claude 1P hosts and their reverse tunnel status.", {
    mutates: false, json: "payload", routes: [get("/api/claude-remote")], details: ["Reads live tunnel supervisor state from the running proxy."] }),
  integration("claude remote status", "[<host>] [--probe] [--json]", "Inspect reverse SSH tunnel liveness and optionally probe remote CA and settings drift.", {
    mutates: false, json: "payload", routes: [get("/api/claude-remote/status")],
    flags: [toggle("--probe", "Run a read-only SSH probe checking remote port forward, CA fingerprint, and settings.json."), jsonFlag()],
    details: ["Read-only inspection; never mutates remote files."] }),
  integration("claude desktop show", "[--json]", "Inspect the desired profile derived on this machine.", {
    mutates: false, json: "envelope",
    details: ["Local config/catalog derivation, not GET of the remote desired profile. On a connected client scope is local; apply uses the hub profile. Catalog derivation may discover upstream models."] }),
  integration("claude desktop move", "<provider/model> <opus|fable|sonnet|haiku> [--default]", "Move an available route to a local Desktop family.", {
    mutates: true, json: "none", flags: [toggle("--default", "Make this route the family default.")],
    details: ["Local profile persistence only; no management HTTP or --json. On connected clients this does not change the hub profile."] }),
  integration("claude desktop default", "<opus|fable|sonnet|haiku> <provider/model|none>", "Set or clear a local Desktop family default.", {
    mutates: true, json: "none", flags: [], details: ["Local profile persistence only; none clears the default. Connected Desktop apply uses the hub profile."] }),
  integration("claude desktop export", "<path|->", "Export the persisted local Desktop profile.", {
    mutates: true, json: "none", flags: [],
    details: ["Local file output; - writes JSON to stdout. There is no --json flag. A file destination is overwritten; this is not a GUI draft export."] }),
  integration("claude desktop import", "<path> [--apply]", "Import a local Desktop profile, optionally applying it as a static gateway.", {
    mutates: true, json: "none", routes: [post("/api/claude-desktop/apply")], flags: [toggle("--apply", "After saving, apply as a static gateway.")],
    details: ["Without --apply this only persists locally. With a live local proxy, gateway apply is delegated by HTTP; otherwise local helpers apply it.",
      "Connected clients refuse import --apply. A saved profile can remain saved after application fails; no --json mode."] }),
  { command: ["claude", "desktop", "apply"], usage: "ocx claude desktop [apply] [--first-party | --gateway [--static|--hybrid|--discovery-only]]",
    summary: "Apply Claude Desktop first-party interception or gateway profile.", routes: [post("/api/claude-desktop/apply")],
    flags: [toggle("--first-party", "Keep Desktop on claude.ai and intercept its Code tab."), toggle("--gateway", "Apply a third-party gateway profile."),
      toggle("--static", "Static gateway model catalog."), toggle("--hybrid", "Hybrid gateway catalog."), toggle("--discovery-only", "Discovery-only gateway catalog.")],
    mutates: true, json: "none",
    details: ["Uses local helpers or the live local apply route; connected gateway clients use the hub profile download path. No --json mode.",
      "First-party requires a local hub with interception enabled. Preserve account-risk warnings, trust prompts and ownership refusals; metadata grants no consent.",
      "Application and committed-marker persistence can diverge; inspect status after application and preserve warnings."] },

  integration("integration client preview",
    "--client <id> --operation <apply|overwrite|disable> [--profile <id>] [--model-names <alias|routed>] [--reasoning-default <model=effort> ... | --clear-reasoning-defaults] [--json]",
    "Inspect a managed client change before choosing whether to apply it.", {
    mutates: false, json: "payload", routes: [post("/api/client-integrations/preview"), post("/api/client-integrations/aside/profiles/{profileId}/preview")],
    flags: [text("--model-names", "Hermes/Command Code apply or overwrite only: alias or routed; omission preserves managed policy."),
      { name: "--client", required: true, value: "string", summary: "File integration ID; --profile needs aside or hermes." },
      text("--profile", "Aside account ID with --client aside, or Hermes profile name with --client hermes."),
      { name: "--operation", required: true, value: "string", summary: "Required apply, overwrite or disable; Aside requires one profile." },
      text("--reasoning-default", "Repeat MODEL=EFFORT to replace the full Droid defaults map; exact model IDs, duplicate keys refused."),
      toggle("--clear-reasoning-defaults", "Droid apply/overwrite only: send an empty map, distinct from omitted inherited defaults."),
      jsonFlag("Emit one validated task result as JSON.")],
    details: ["Uses an existing passive model snapshot; an unavailable preview never secretly refreshes providers or changes client files.",
      "A valid refused plan, including an unbound refusal, is readable inspection. Only an applicable bound token can accompany a later write; repeat the original command intent.",
      "Shows structural paths and consequences, not secret values or a client-file diff."] }),
  integration("integration client history remove", "--op <opId> --yes [--client aside [--profile <id>] | --client hermes --profile <name>] [--json]",
    "Retire a selected rollback-history entry and its retained snapshot.", {
    mutates: true, json: "payload",
    routes: [remove("/api/client-integrations/journal"), remove("/api/client-integrations/aside/profiles/journal"),
      remove("/api/client-integrations/aside/profiles/{profileId}/journal")],
    flags: [{ name: "--op", required: true, value: "string", summary: "Exact operation ID to retire." },
      { name: "--yes", required: true, value: "boolean", summary: "Required explicit confirmation of irreversible rollback-history retirement." },
      text("--client", "File integration ID; --profile needs aside or hermes."),
      text("--profile", "Aside account ID with --client aside, or Hermes profile name with --client hermes."), jsonFlag("Emit one validated task result as JSON.")],
    details: ["journal remove is an alias. Omitting --client addresses the global journal; --client aside selects Aside history and optional --profile narrows it; --client hermes needs --profile. Other clients are rejected for deletion scope.",
      "The server protects the latest row and validates ownership. snapshotRemoved:false reports committed retirement with incomplete cleanup and exits1; never retry blindly or claim rollback."] }),
  integration("integration client sync", "--client aside [--json]", "Refresh the managed Aside profiles through their existing owner.", {
    mutates: true, json: "envelope", routes: [post("/api/client-integrations/aside/sync")],
    flags: [{ name: "--client", required: true, value: "string", summary: "Explicit client; profile selectors require aside." },
      jsonFlag("Emit one validated task result as JSON.")],
    details: ["Uses the existing local attested synchronization exchange; no new public target/auth option, profile override or broad sync fallback.",
      "ocx client sync aside prints the management API result, as the dashboard receives it.",
      "Empty results mean no eligible profiles. Partial or malformed outcomes stay nonzero with safe per-profile recovery facts."] }),

  integration("claude desktop profile show", "[--json]", "Read the selected running proxy’s Desktop profile and available models.", {
    mutates: false, json: "payload", routes: [get("/api/claude-desktop")], flags: [jsonFlag("Emit one validated task result as JSON.")],
    details: ["The existing claude desktop show remains local. Runtime profile observation can gather model inventory; it is not guaranteed offline."] }),
  integration("claude desktop profile import", "<file|-> [--json]", "Validate and save a Desktop profile on the selected running proxy.", {
    mutates: true, json: "payload", routes: [put("/api/claude-desktop")], flags: [jsonFlag("Emit one validated task result as JSON.")],
    details: ["Bounded JSON file or explicit stdin; canonical DesktopProfile validation and the management owner retain availability, concurrent-save and applied-marker rules.",
      "Save only: --apply and native-mode flags are refused, and failed management writes never save a local fallback. Apply separately through the existing Desktop workflow."] }),

  integration("integration native cursor status", "[--json]", "Read Cursor installation, gateway requirements and model capabilities.", {
    mutates: false, json: "payload", routes: [get("/api/native-integrations/cursor")], flags: [jsonFlag("Emit one validated task result as JSON.")],
    details: ["Status can gather model inventory but does not install or toggle Cursor. A displayed placeholder does not authorize a credential-required listener."] }),
  integration("integration native cursor local-installer", "[--json]", "Read the available Cursor installer link without downloading or installing it.", {
    mutates: false, json: "payload", routes: [get("/api/native-integrations/cursor/local-installer")], flags: [jsonFlag("Emit one validated task result as JSON.")],
    details: ["May fetch the public update manifest. available:false and nullable reason are valid observations; no installation or trust change is performed."] }),

  integration("connect antigravity", "[--model <id>] [--json]", "Point Google's Antigravity desktop app at this proxy, keeping a restore record.", {
    mutates: true, json: "payload", routes: [post("/api/gateway-clients/{id}/connect")],
    flags: [text("--model", "Default model selector written to the Antigravity settings."), jsonFlag()],
    details: ["Updates the Antigravity user settings on this machine. With no running proxy the same change is made locally, provided the configured port is fixed. The proxy bind must permit local requests without a data-plane credential."] }),
  integration("connect agy", "[--json]", "Point Google's agy CLI at this proxy, keeping a restore record.", {
    mutates: true, json: "payload", routes: [post("/api/gateway-clients/{id}/connect")],
    details: ["Updates shell profiles on this machine. With no running proxy the same change is made locally, provided the configured port is fixed. The proxy bind must permit local requests without a data-plane credential."] }),
  { command: ["connect", "antigravity", "status"], usage: "ocx connect antigravity|agy status [--json]",
    summary: "Show whether Antigravity or agy is connected, which files carry it, and any admin_settings or environment override that wins.",
    routes: [get("/api/gateway-clients")], flags: [jsonFlag("Emit the client status as JSON.")], mutates: false, json: "payload",
    details: ["agy is an alias of antigravity. Works on this machine only; the files are the Antigravity user settings (antigravity) or shell profiles (agy).",
      "With no running proxy the files are inspected locally; nothing is changed. Works whatever the proxy bind requires."] },

  { command: ["disconnect", "antigravity"], usage: "ocx disconnect antigravity|agy [--json]",
    summary: "Undo the Antigravity or agy connection: restore byte for byte, or path by path when the files changed since.",
    routes: [post("/api/gateway-clients/{id}/disconnect")], flags: [jsonFlag()], mutates: true, json: "payload",
    details: ["agy is an alias of antigravity. Works on this machine only; the files are the Antigravity user settings (antigravity) or shell profiles (agy).",
      "With no running proxy the files are restored locally. Works even when the proxy bind needs a data-plane credential, so a connection can always be undone."] },
];
