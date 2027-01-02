import type { Capability, CapabilityFlag, HeadCapability, CapabilityRoute } from "./capability-types";

const get = (path: string): CapabilityRoute => ({ method: "GET", path });
const post = (path: string): CapabilityRoute => ({ method: "POST", path });
const put = (path: string): CapabilityRoute => ({ method: "PUT", path });

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const numeric = (name: string, summary: string): CapabilityFlag => ({ name, value: "number", summary });
const jsonFlag = (summary = "Emit the result as JSON."): CapabilityFlag => toggle("--json", summary);

function sshFlags(): CapabilityFlag[] {
  return [
    text("--proxy-command", "Explicit ProxyCommand for the alias, passed to ssh on the command line: an absolute path, then words of letters, digits and . _ / : @ + , = - separated by single spaces. Needs --ssh-user, --ssh-port and --exclusive. The link then reads no ssh_config (-F none): the Home offers its SSH agent's keys or a default ~/.ssh/id_* key, or only the --ssh-identity-file key when one is given."),
    text("--ssh-user", "SSH user of the explicit route: a letter or _ then up to 31 letters, digits, ., _ or -."),
    numeric("--ssh-port", "SSH port of the explicit route, 1 to 65535."),
    text("--ssh-identity-file", "The private key the link authenticates with (link.route/2): an absolute path of letters, digits and . _ + - /. Needs the explicit route. ssh then offers that key alone (IdentitiesOnly=yes, IdentityAgent=none) for every command and tunnel of the link. The Home refuses a missing, symlinked, unreadable or group- or other-accessible file, and a Windows Home refuses the flag; it never reads the key. The key's directory and every directory above it must be owned by this user or root and not writable by group or others (a sticky directory above the key, such as /tmp, excepted), and every symlink on the path must be owned by this user or root; a folder created under umask 002 is group-writable and is refused. Use a path that passes, or run chmod go-w on a private folder this user owns (its own, or one a tool made for it); never change a shared or system directory such as /tmp or another user's symlink, even as root (hints identity_file_directory, identity_file_ancestor)."),
    toggle("--exclusive", "The link keeps exactly its alias as its one route and refuses route edits."),
  ];
}

type Options = Pick<Capability, "mutates" | "json" | "details" | "usage" | "bannerLines">
  & Partial<Pick<Capability, "routes" | "flags">>;

function capability(path: string, summary: string, options: Options): Capability {
  const { mutates, json, routes = [], flags = [], ...help } = options;
  return { command: path.split(" "), summary, routes, flags, mutates, json, ...help };
}

export const HEAD_CAPABILITIES: readonly HeadCapability[] = [
  {
    invocations: ["--version", "-v", "version"],
    summary: "Print the CLI version and exit.",
    bannerLine: "ocx --version | -v          Print version",
  },
  {
    invocations: ["help", "--help", "-h"],
    summary: "Print the command list, or one command's usage with `ocx help <command>`.",
    bannerLine: "ocx help [command]          Show help for a command",
  },
];

/**
 * Capabilities declared so far. Incomplete by design: later phases add verbs.
 * `ocx capabilities` is the index of what is listed here, not of every CLI command.
 * A capability must not name a route the command does not actually fetch.
 */
export const CAPABILITIES: readonly Capability[] = [
  { command: ["skills", "list"], summary: "List the operating guides bundled with this CLI version.", usage: "ocx skills list [--json]",
    flags: [jsonFlag("Emit the CLI version and skill names as JSON.")], routes: [], mutates: false, json: "envelope" },
  { command: ["skills", "get"], summary: "Read a bundled guide or one reference without contacting the proxy.",
    usage: "ocx skills get ocx [--references | --reference <name>] [--json]",
    flags: [toggle("--references", "List available reference files instead of printing the guide."), text("--reference", "Print one reference by filename or short name."),
      jsonFlag("Emit the selected Markdown or reference list as JSON.")],
    routes: [], mutates: false, json: "envelope", details: ["Reads version-matched content. Does not install a skill in the agent harness."] },

  { command: ["codex-provider"], bannerLines: ["ocx codex-provider <sub>    Confirm custom Codex provider routing: status|allow|revoke"],
    summary: "Inspect, allow or revoke custom Codex provider routing consent.", routes: [],
    flags: [toggle("--yes", "Explicitly approve the named provider without an interactive prompt.")], mutates: true, json: "none",
    usage: "ocx codex-provider <status|allow <id> [--yes]|revoke <id>>",
    details: ["Only local loopback routing for Responses providers using OpenAI authentication is supported. No custom credentials/headers, authless mode or client compaction. Unapproved providers are never changed."] },

  capability("chatgpt", "Experimental ChatGPT app-server shim: launch, restore or status (macOS only).", {
    mutates: true, json: "none", bannerLines: ["ocx chatgpt <sub>          Experimental app-server shim: launch|restore|status (macOS)"],
    details: ["Default off; launch requires chatgptDesktop.appServerShim: true. Restore removes the generated launcher."] }),

  capability("link probe", "Probe an SSH host fingerprint and OpenCodex version without trusting it.", {
    mutates: true, json: "payload", routes: [post("/api/link/probe")], flags: [...sshFlags(), jsonFlag("Emit alias, fingerprint, key type and version as JSON.")],
    usage: "ocx link probe <alias> [--proxy-command <cmd> --ssh-user <user> --ssh-port <port> [--ssh-identity-file <path>]] [--exclusive] [--json]",
    details: ["Requires loopback admin authority on the Home. Stores only a temporary pending offer; does not persist host trust or issue a link key."] }),
  capability("link add", "Connect an SSH Child to this Home after confirming its fingerprint.", {
    mutates: true, json: "payload", routes: [post("/api/link/probe"), post("/api/link/confirm-host"), post("/api/link/apply")],
    flags: [text("--expect-fingerprint", "Exact SHA256 host fingerprint; required without an interactive TTY."), ...sshFlags(),
      text("--operation-id", "Journal the enrollment under this id (1-128 letters, digits, . _ : -): reserved ids, a mark per Home effect and the outcome; a repeat with the same id and parameters replays it. Needs --expect-fingerprint."),
      toggle("--require-ephemeral", "Refuse (409 full_install_present) a Child where any runnable full ocx exists, before any plant, key or Child change."),
      jsonFlag("Emit the verified link result as JSON.")],
    usage: "ocx link add <alias> [--expect-fingerprint SHA256:…] [--proxy-command <cmd> --ssh-user <user> --ssh-port <port> [--ssh-identity-file <path>]] [--exclusive] [--operation-id <id>] [--require-ephemeral] [--json]",
    details: ["Requires loopback admin authority on the Home. Without a fingerprint, requires a TTY and explicit yes after showing the offered fingerprint. Never prints the link key.",
      "Preflights bound Child restart support and curl, connects, restarts once and verifies a fresh authenticated catalog relay before success. Post-connect failures can leave Child config; the failure names the attempt's link id. Before retrying, on a full install run ocx disconnect --expect-link <id> and, if it disconnected, ocx restart. A lightweight Child has no ocx: run its planted ocx-child's detach --expect-link <id> instead (~/.cache/opencodex/bin/ocx-child; in Command Prompt on Windows %LOCALAPPDATA%\\opencodex\\bin\\ocx-child.exe, or %USERPROFILE%\\.cache\\opencodex\\bin\\ocx-child.exe where LOCALAPPDATA is not set; a copy placed by hand in ~/.local/bin, or %USERPROFILE%\\.local\\bin on Windows; none need be on PATH). Either acts only while the Child belongs to that link. A build older than --expect-link refuses it before it acts: then leave a lightweight Child as it is, and on a full install run ocx disconnect and ocx restart only if ocx connect status --json shows that id, right after that check, and otherwise leave it as it is."] }),
  capability("link port", "Allocate a free loopback port for a remote home link.", {
    mutates: false, json: "envelope", flags: [jsonFlag("Emit the selected port as JSON.")], usage: "ocx link port [--json]",
    details: ["Local temporary loopback socket allocation; no management API request.", "Always emits a CLI-shaped {port} JSON object, even without --json."] }),
  capability("link issue", "Issue one link credential and record its tunnel metadata.", {
    mutates: true, json: "payload", routes: [post("/api/link/issue"), post("/api/link/ephemeral")],
    flags: [text("--clients", "Initial device selection: listed clients start on for this device, and Codex and Claude Code start off unless listed; other clients inherit Home defaults. Omitted, the device inherits every Home default, including an off Codex or Claude Code. Not with --ephemeral."),
      text("--alias", "SSH host alias for the linked machine; required without --ephemeral, refused with it."),
      { name: "--tunnel-port", value: "number", required: true, summary: "Remote loopback port for the reverse tunnel, or the port the instance reaches this Home's link listener on with --ephemeral." },
      toggle("--ephemeral", "Issue an SSH-free leased link for one generation of an instance (contract link.ephemeral/1)."),
      text("--instance-id", "With --ephemeral: the instance the link belongs to; also its alias."),
      numeric("--generation", "With --ephemeral: the instance's generation; a newer one replaces the previous link and shuts its key out at once."),
      numeric("--lease-ttl", "With --ephemeral: lease length in seconds (30-2592000); the link is refused and removed when it ends."),
      toggle("--authless", "With --ephemeral: the new generation's ocx-child runs Codex without a ChatGPT login (per-link Codex routing, contract link.codex-routing/1); a replacement never inherits the previous generation's override."),
      jsonFlag("Emit the issue result as JSON.")],
    details: ["Human-only handoff: issues a credential and prints its plaintext once. Never capture it in an agent transcript. Requires loopback admin authority; tunnel port must be 1024-65535.",
      "With --ephemeral no SSH runs: the Home stores only the key's fingerprint, admits the key on its link listener alone, refuses an older or repeated generation of the instance, and removes the link when its lease ends. The instance must reach the Home's loopback link listener through its own bridge."] }),
  capability("link renew", "Extend the lease of an ephemeral link's current generation.", {
    mutates: true, json: "payload", routes: [post("/api/link/ephemeral/renew")],
    flags: [{ name: "--instance-id", value: "string", required: true, summary: "The instance whose lease to extend." },
      { name: "--generation", value: "number", required: true, summary: "The instance's current generation; another generation is refused." },
      { name: "--lease-ttl", value: "number", required: true, summary: "New lease length in seconds from now (30-2592000)." }, jsonFlag("Emit the renewal as JSON.")],
    details: ["Requires loopback admin authority. An expired lease cannot be renewed: issue a newer generation. Prints {linkId, lease}; no key."] }),
  capability("link override", "Set or clear one ocx-child link's per-link Codex routing on this Home.", {
    mutates: true, json: "payload", routes: [put("/api/link/{id}/overrides")],
    flags: [{ name: "--link-id", value: "string", required: true, summary: "The ocx-child link to change." },
      { name: "--codex-desktop-authless", value: "string", required: true, summary: "on: that Child's Codex uses model_provider opencodex with requires_openai_auth = false (no ChatGPT login); off: today's routing." },
      jsonFlag("Emit {linkId, overrides, codexRouting} as JSON.")],
    usage: "ocx link override --link-id <id> --codex-desktop-authless <on|off> [--json]",
    details: ["Contract link.codex-routing/1. Changes this Home's links.json only: the Home's own Codex settings, config and login are untouched. The Child applies it at its next sync, and a running Codex picks it up when it restarts.",
      "Only an ocx-child link takes it (409 override_unsupported for a full Child, which keeps its own codexDesktopAuthless). Refused while a Child operation or a revoke holds the link (409) or after its lease expired (409 lease_expired)."] }),
  capability("link status", "Read link listener and tunnel status.", {
    mutates: false, json: "payload", routes: [get("/api/link/status")], flags: [jsonFlag("Emit the K16 status payload as JSON.")], usage: "ocx link status [--json]",
    details: ["Reads live listener/tunnel metadata; when no proxy is found, falls back to the local link store. Always emits JSON on stdout.",
      "An ocx-child row carries child.acpQuota, the Antigravity quota that Child last advertised, with receivedAt, ageMs and fresh from this Home's clock. It is shown only and never used for account selection or routing. In a terminal without --json the same quota also prints as readable lines on stderr.",
      "Home-initiated links report recent authenticated HTTP delivery in relayHealth, with inference readiness reported as unknown."] }),
  capability("link diagnostics", "Read this computer's bounded Remote Link diagnostics file.", {
    mutates: false, json: "envelope",
    flags: [numeric("--limit", "Newest records to show, 1-1000; default 200."), text("--since", "Only records at or after this ISO time or epoch-millisecond timestamp."),
      jsonFlag("Emit the ocx.link.diagnostics/1 document as JSON.")],
    usage: "ocx link diagnostics [--limit <n>] [--since <iso-time|epoch-ms>] [--json]",
    details: ["Reads <configDir>/link/diagnostics.jsonl and its backup diagnostics.jsonl.1 directly, oldest first, without the proxy or a management route. Never creates, hardens or writes a file, and skips the Codex-shim repair preflight.",
      "Reads only regular files (never through a symlink, FIFO or symlinked link directory), at most the newest 256 KiB of each. Every line is re-checked against the writer's allowlist: tunnel and relay event/outcome/state words, generated UUIDs, numbers and timestamps. Lines that fail are counted in skipped, never printed.",
      "Exit 0 including when nothing is recorded yet, which prints the file path. The dashboard reads the same records through GET /api/link/diagnostics."] }),
  capability("link revoke", "Revoke a link credential and remove its link record.", {
    mutates: true, json: "envelope", routes: [{ method: "DELETE", path: "/api/link/{id}" }],
    flags: [{ name: "--link-id", value: "string", required: true, summary: "Link id to revoke." }, jsonFlag("Emit the revoked link id as JSON."),
      toggle("--force", "Explicitly skip remote disconnect while retiring the local link; requires --yes."),
      toggle("--yes", "Confirms force only; refused without --force."),
      text("--operation-id", "Journal the revoke under this id; a purge records the Child's purged:true as its receipt, and a repeat replays the outcome even after the link is gone.")],
    details: ["Requires a valid link ID and loopback admin authority. Explicit force additionally requires --yes.",
      "Ordinary revoke always emits {linkId} JSON; forced revoke has human output or a JSON cleanup receipt. Already-revoked link_not_found is idempotent success.",
      "Ordinary revoke retains its no-body and idempotent behavior. Forced success reports remoteCleanup:skipped from invocation intent; already-missing link reports unverified. Neither proves the remote client disconnected.",
      "After a forced revoke of a full install, run ocx disconnect --expect-link <id> on the machine, which acts only while it is connected to this link; an OpenCodex older than that flag refuses it as a usage error before it acts on the link, and then run ocx disconnect only if ocx connect status --json there shows this link's id or no connection, right after that check (an enrollment that lands between the two commands would be removed); if it shows another link, a hub or another Home, or its state cannot be read, leave it. For a lightweight (ocx-child) Child, use ocx link recover --link-id <id>, which acts only when the machine's records name this link or nothing at all, and refuses a machine another link owns. No new enrollment, SSH trust or credential action is implied."],
    usage: "ocx link revoke --link-id <id> [--force --yes] [--operation-id <id>] [--json]" }),
  capability("link recover", "Clean an ephemeral Child that a forced revoke or an interrupted enrollment left behind.", {
    mutates: true, json: "envelope", routes: [post("/api/link/recover"), get("/api/link/recover")],
    flags: [text("--link-id", "Force-revoked ephemeral link whose tombstone names the machine; exactly one of --link-id or --operation-id."),
      text("--operation-id", "Link operation whose journal entry names the machine; needs the link operation journal."),
      toggle("--list", "List the forced revokes still waiting for cleanup (link id, alias, revokedAt); takes no other option."),
      toggle("--forget", "Drop the tombstone for --link-id without contacting its machine, for a machine gone for good; runs on the Home, refused while the link exists and from an agent or CI runner."),
      toggle("--yes", "Confirms --forget."), jsonFlag("Emit the {linkId, outcome, purged} receipt, the {tombstones} list or the {linkId, outcome} forget answer as JSON.")],
    usage: "ocx link recover (--link-id <id> | --operation-id <id>) [--json] | --list [--json] | --forget --link-id <id> --yes [--json]",
    details: ["Runs the managed planted ocx-child's disconnect --purge --expect-link <id> over the link's alias with its pinned host key, never a sibling route. The Child restores only when its state and its CODEX_HOME ownership record both name that link.",
      "Succeeds only on the Child's receipt naming that link with purged:true, or purged:false when the binary stays for another home's running relay; then the tombstone (or journal entry) is settled. residual and conflict answers (409) change nothing on the Child; do not answer a residual one with a plain ocx-child detach on the machine, which would also restore and remove a link an interrupted attach left; a person on the Home can forget the tombstone of a machine that is gone or whose cleanup cannot be proven.",
      "A forced revoke of a Home-initiated ephemeral link writes the tombstone; a link that still exists answers link_present, and any other Home-initiated link naming the same alias (case-insensitive) answers alias_linked before the machine is contacted. Without a link operation journal, --operation-id answers operation_journal_unavailable."] }),
  capability("link reconnect", "Restart a Home-initiated link's SSH tunnel now.", {
    mutates: true, json: "envelope", routes: [post("/api/link/{id}/reconnect")],
    flags: [{ name: "--link-id", value: "string", required: true, summary: "Home-initiated link id whose tunnel to restart." }, jsonFlag("Emit the restarted link id as JSON.")],
    usage: "ocx link reconnect --link-id <id> [--json]",
    details: ["Requires a valid link ID and loopback admin authority. Stops the current ssh child, clears any backoff or failed state and starts a fresh attempt; read ocx link status for the outcome.",
      "A Child-initiated link is refused with link_not_home_initiated: its own computer owns and retries that tunnel.",
      "A link that an unsettled journalled revoke keeps down (ocx link status: failed, reason revoke_unsettled) is refused with link_suspended (exit 5) and nothing is stopped; the message names the revoke's operation id and the next step (ocx link operations resolve, or first repeat a revoke that did not record its outcome).",
      "Emits {linkId} JSON when the tunnel was restarted."] }),
  capability("link cleanup", "Inspect Remote Link Child platforms and show disconnect guidance.", {
    mutates: false, json: "payload", flags: [text("--link-id", "Check only this link."), jsonFlag("Emit {links, changed:false} as JSON.")],
    usage: "ocx link cleanup [--link-id <id>] [--json]",
    details: ["Runs on the Home from its local link store. Asks each Home-initiated Child for its platform over the link's pinned SSH trust (the fixed %OS% probe, then uname -s) and reports Windows Children with disconnect guidance.",
      "Never revokes, disconnects or edits a link. An ordinary ocx link revoke --yes disconnects a Windows Child through PowerShell over the recorded SSH trust."] }),

  capability("remote-workspace pair", "Enroll this executor with one Hub using a one-time code from stdin and locally approved roots.", {
    mutates: true, json: "payload",
    flags: [jsonFlag("Emit the public local executor status."), toggle("--pairing-code-stdin", "Read the one-time pairing code from stdin."),
      text("--root", "Approve an absolute workspace directory; repeatable."), text("--toolchain-root", "Approve a read-only toolchain directory; repeatable."),
      text("--executor-helper", "Select a reviewed native helper file."), text("--name", "Name this executor.")],
    details: ["Executor-local state/control; no Hub management API routes.",
      "Pairing consumes a human-provided one-time code from stdin and persists enrollment; approved roots and platform confinement determine capabilities."],
    usage: "ocx remote-workspace pair <hub-url> --pairing-code-stdin --root <absolute-path> [--root <absolute-path> ...] [--toolchain-root <absolute-directory> ...] [--executor-helper <absolute-file>] [--name <device-name>] [--json]" }),
  capability("remote-workspace agent", "Keep the paired executor connected to its Hub.", {
    mutates: true, json: "none",
    details: ["Executor-local state/control; no Hub management API routes.", "Maintains the enrolled executor connection to the Hub until interrupted."],
    usage: "ocx remote-workspace agent" }),
  capability("remote-workspace status", "Read local executor enrollment and available capabilities without printing credentials.", {
    mutates: false, json: "payload", flags: [jsonFlag("Emit the public local executor status.")],
    details: ["Executor-local state/control; no Hub management API routes.",
      "Reports local enrollment and platform/helper capabilities without credentials; not Hub device/runtime/session inventory."],
    usage: "ocx remote-workspace status [--json]" }),

  capability("models price", "Read the saved manual price for an exact provider/model selector.", {
    mutates: false, json: "envelope", routes: [get("/api/providers/{provider}/model-costs")],
    flags: [jsonFlag("Emit provider, modelId, and cost (null for automatic pricing).")],
    details: ["The provider must be configured; everything after the first slash is the exact upstream model ID."], usage: "ocx models price <provider/model> [--json]" }),
  capability("models set-price", "Save four manual USD-per-1M-token rates, or restore automatic pricing for one model.", {
    mutates: true, json: "envelope", routes: [put("/api/providers/{provider}/model-costs")],
    flags: [numeric("--input", "Input rate; required unless --auto is used."), numeric("--output", "Output rate; required unless --auto is used."),
      numeric("--cache-read", "Cache read rate; defaults to 0."), numeric("--cache-write", "Cache write rate; defaults to 0."),
      toggle("--auto", "Remove this model's override; cannot be combined with rates."), jsonFlag("Emit the saved price or reset result as JSON.")],
    details: ["Uses the exact upstream model ID after the first slash. Omitted cache rates default to zero; sibling model prices are preserved."],
    usage: "ocx models set-price <provider/model> (--input <N> --output <N> [--cache-read <N>] [--cache-write <N>]|--auto) [--json]" }),
  capability("models set", "Save per-model overrides for a routed model, or clear them back to the computed values.", {
    mutates: true, json: "envelope", routes: [put("/api/model-settings")],
    flags: [text("--context-window", "Context window in tokens; 0 or - clears the override."), text("--modalities", "Comma-separated text,image,audio; - clears the override."),
      text("--reasoning-efforts", "Comma-separated ladder; \"\" for no reasoning, - to inherit."),
      text("--default-reasoning-effort", "Ladder member a request inherits when it omits one; - to inherit."),
      toggle("--reset", "Clear every override on this model; cannot be combined with the options above."), jsonFlag("Emit the saved state as JSON.")],
    details: ["Only routed provider/model selectors are supported. At least one option or --reset is required.",
      "Context 0 or - and modalities/default effort - clear to null; reasoning efforts - restores inheritance while an empty string stores an empty ladder.",
      "--reset clears every override (including the API-only responsesCustomTools) with null and cannot be combined with other settings. A saved-but-catalog-refresh-failed receipt must not be mistaken for an unsaved change."],
    usage: "ocx models set <provider/model> [--context-window <tokens|0|->] [--modalities <text,image,audio|->] [--reasoning-efforts <levels|->] [--default-reasoning-effort <level|->] [--reset] [--json]" }),

  // No management route: `collectStatus` identity-probes `/healthz` through
  // `findLiveProxy` and reads local config. Declaring `GET /api/status` here was wrong
  // -- that route does not exist, and the registry cross-check caught it.
  capability("status", "Proxy status, engine selection and blockers, injection state, and version skew between this CLI and the running proxy.", {
    mutates: false, json: "envelope", flags: [jsonFlag("Emit the status envelope as JSON.")],
    details: ["Reads /healthz plus local config; drives no management API route.",
      "--json reports the local engineSelection (requested, engine, blockers) separately from the running proxy.engine.",
      "--json includes install: {method: bun|npm|pnpm|mise|source|standalone|unknown, evidence: {basis, mise?, error?}} from the updater's install detector."] }),

  capability("resolve", "One JSON document naming the config home, the effective port, and the identity-checked proxy liveness verdict.", {
    mutates: false, json: "envelope", routes: [get("/api/system/capabilities")], flags: [jsonFlag("Emit the resolve document as JSON (the shell contract).")],
    details: ["Exit 0 carries a trustworthy verdict (live or proven absent); exit 1 means the CLI could not resolve and a caller must refuse to guess — unknown liveness never reads as absent.",
      "Built for embedding shells (desktop app): the liveness budgets stay owned by src/server/proxy-liveness.ts."] }),

  capability("hub invite", "Mint a single-use pairing code on a hub and print the exact `ocx connect` line for one more machine.", {
    mutates: true, json: "envelope",
    flags: [jsonFlag("Emit code, expiresAt, dataUrl, managementUrl, and command."),
      text("--data-url", "Advertise this data origin instead of hub.dataPublicOrigin or the bind address."),
      text("--management-url", "Confirm the management origin; it must equal hub.managementPublicOrigin."),
      text("--clients", "Pre-select codex and/or claude in the printed connect command.")],
    details: ["Hub only: refuses when runtimeRole is not hub, and requires a running attested proxy.",
      "The code is secret, single-use and short-lived; it is bound to hub.managementPublicOrigin and to the connecting machine's loopback browser origin.",
      "The bound browser origin is always printed; when it is not http://localhost:10100 the warning names the port the connecting machine must use.",
      "Refuses when the advertised data origin would be loopback (a loopback or wildcard bind with no hub.dataPublicOrigin and no --data-url) rather than printing a line that dials the other machine itself.",
      "Prints no data-plane token. Remote machines receive their own revocable per-client key from the exchange.",
      "Mints through the attested local pairing-grant route, the same one ocx gui pair uses; no admin token is read."] }),

  // One command drives all three: start returns the new secret once, commit promotes it,
  // and abort unwinds a rotation that could not be confirmed. They are not separate verbs
  // because a half-rotation is not a state an operator should be able to leave behind.
  capability("connect rotate", "Rotate the connected client's data key against the hub, with commit and abort.", {
    mutates: true, json: "payload", routes: [post("/api/keys/rotate"), post("/api/keys/rotate/commit"), { method: "DELETE", path: "/api/keys/rotate" }],
    flags: [toggle("--pairing-code-stdin", "Read a one-time pairing code from stdin as the rotation authority."),
      toggle("--admin-token-stdin", "Read the hub admin token from stdin as the rotation authority."), jsonFlag("Emit the rotation result as JSON.")],
    details: ["Requires transient authority on stdin; the credential is never persisted or echoed.",
      "A rotation left pending by a crash is resumed here — startup and status stop rather than guess which key generation is live."] }),

  capability("restart", "Request a graceful restart of the verified running proxy, preserving routing.", {
    mutates: true, json: "none", routes: [post("/api/system/restart"), post("/api/stop")], usage: "ocx restart",
    details: ["Waits a bounded time for in-flight requests, then restarts even if some have not finished. A successful restart does not show whether an interrupted request took effect upstream. If no proxy is running, it uses the normal ocx ensure start policy instead and sends no request.",
      "When the running proxy is older than this CLI and is a standalone macOS or Linux proxy, it stops that proxy through POST /api/stop and starts the current installation."] }),

  capability("update", "Plan or apply an OpenCodex update.", {
    mutates: true, json: "envelope",
    flags: [toggle("--plan", "Preview an orchestrated update with --json."), toggle("--yes", "Apply an orchestrated update with --json."),
      jsonFlag("Emit a versioned plan or result."),
      text("--tag", "Select latest or preview for the legacy update or plan. With --desktop, preview lets this run install a signed preview; without it only stable releases are considered."),
      text("--version", "Select an exact package version for a plan or apply. With --desktop, pin the published release or the installed version. An installed pin can report up-to-date even when a newer release exists."),
      toggle("--allow-downgrade", "With a package --plan or --yes and --version, permit an older version (minimum 2.97.0)."),
      text("--expect-plan", "Require the apply plan to match this planToken."), text("--not-after", "Refuse mutation after this Unix millisecond deadline."),
      toggle("--desktop", "Update a Desktop installation headlessly (Windows MSI, macOS app, Linux deb; signature- and SHA-256-verified)."),
      toggle("--check", "Check Desktop without installing. Omit --version to discover updates. A newer target reports available. For a target at or below the installed version, the updater reports old-runtime-serving if it identifies an older runtime serving this installation.")],
    details: ["Orchestrated exit codes: 0 verified or up-to-date; 10 refused; 11 previous version verified; 12 uncertain; 64 usage.",
      "--desktop exit codes: 0 done or up to date; 1 nothing installed; 2 old runtime still serving or reboot pending; 3 installer uncertain; 64 usage."] }),

  capability("capabilities", "List the declared CLI capabilities and the management routes they drive.", {
    mutates: false, json: "envelope",
    flags: [jsonFlag("Emit the full capability table as JSON."), toggle("--contracts", "List supported versioned contracts."),
      toggle("--mutating-only", "Restrict output to capabilities that mutate state."), text("--route", "Show which capabilities drive a management route.")],
    details: ["Start here when driving ocx programmatically: it is the declared surface index, not a complete verb list."] }),

  capability("provider list", "Configured providers with connectivity and selected models.", {
    mutates: false, json: "envelope", flags: [jsonFlag("Emit the provider list as JSON."), toggle("--jsonl", "Emit one configured provider per JSON line.")],
    details: ["Local config and registry read, not GET /api/providers. --json and --jsonl are mutually exclusive.",
      "Each configured row carries active: false while this device is linked to a Home (a Remote Link Child or a Hub-mode client), whose providers serve instead; true when the row serves. Credential values are never printed."],
    usage: "ocx provider list [--json|--jsonl]" }),
  capability("provider resets", "Recently detected quota resets and whether reset notifications are enabled.", {
    mutates: false, json: "payload", routes: [get("/api/quota-resets")],
    flags: [jsonFlag("Emit reset events as JSON."), numeric("--limit", "Limit returned events; defaults to 20, capped at 100.")],
    usage: "ocx provider resets [--limit <n>] [--json]", details: [] }),
  capability("provider keychain", "Move a provider's API key into the OS keychain, restore it, or report where it lives.", {
    mutates: true, json: "payload", routes: [get("/api/providers/keychain"), post("/api/providers/keychain")],
    flags: [jsonFlag("Emit the keychain status or result as JSON.")],
    details: ["status reads by provider name; store/restore POST {name,action}. These move an existing secret between config and OS keychain; keep credential material out of transcripts."],
    usage: "ocx provider keychain <name> [status|store|restore] [--json]" }),

  capability("companion", "Inspect companion settings, filtered usage and timeline, and configure preferences.", {
    mutates: true, json: "payload", routes: [get("/api/companion/settings"), put("/api/companion/settings")], flags: [jsonFlag("Emit companion settings as JSON.")],
    details: ["show/default reads settings; set key=value and reset write settings. Values parse as JSON when valid.",
      "usage reads today and 30-day totals using saved display filters; partial range failure returns exit1 and keeps available results.",
      "timeline is a separate read of the usage timeline with explicit model selection/provider exclusion and completeness metadata; it does not change settings."],
    usage: "ocx companion show [--json] | ocx companion set <key>=<value> [...] [--json] | ocx companion reset [--json]" }),

  capability("usage", "Token and estimated-cost report over a time range.", {
    mutates: false, json: "payload", routes: [get("/api/usage")],
    flags: [text("--range", "today | 1d | 7d | 30d | all; default 30d."), text("--surface", "all | codex | claude | grok; default all."),
      text("--since", "Inclusive epoch milliseconds or ISO datetime with timezone; requires --until."),
      text("--until", "Inclusive end; requires --since. Custom bounds override --range."), text("--provider", "Filter provider."), text("--model", "Filter model."),
      jsonFlag(), text("--api-key-id", "Exact nonblank management key scope; connected clients refuse this before reading their enrolled key."),
      text("--classifier-stage", "all selects both marked stages; stage1 or stage2 selects one. Omit for all traffic. Connected clients must run on the hub or omit this filter."),
      text("--search", "Model-row substring view over model/provider/resolvedModel; top100 by tokens. Whole-report totals stay unchanged.")],
    details: ["Alias of observe usage. Connected clients read only their enrolled-key Hub report through /v1/usage; caller --api-key-id is refused before key read/transport and never grants management authority.",
      "Nonclient --api-key-id uses /api/usage and requires matching filter acknowledgment. An unknown acknowledged key is empty/matched:false, not404. Custom-window acknowledgment remains required.",
      "--search filters only returned model rows after scope acknowledgment. Blank search selects the top100 model rows; modelView reports match/return counts without recomputing totals.",
      "Nested compare reads the named range and the previous equal window; --range all is refused."],
    usage: "ocx usage [--range <today|1d|7d|30d|all>] [--surface <all|codex|claude|grok>] [--since <epoch-ms|ISO-datetime>] [--until <epoch-ms|ISO-datetime>] [--provider <name>] [--model <id>] [--api-key-id <id>] [--classifier-stage <all|stage1|stage2>] [--search <text>] [--json]" }),

  capability("logs", "Recent request log rows, filterable by provider, model, conversation, account, and status.", {
    mutates: false, json: "payload", routes: [get("/api/logs")],
    flags: [text("--provider", "Filter provider, including failover attempts."), text("--model", "Filter model, including failover attempts."),
      text("--status", "Filter status code."), text("--conversation", "Filter conversation ID."), text("--account", "Filter stable account log label."),
      text("--classifier-stage", "all selects both marked stages; stage1 or stage2 selects one. Omit for all traffic."),
      numeric("--limit", "Positive row limit; default 200."), toggle("--follow", "Poll for new rows; add --jsonl to emit JSONL."), toggle("-f", "Alias of --follow."),
      jsonFlag(), toggle("--jsonl", "Emit one row per JSON line; exclusive with --json."),
      toggle("--events", "Versioned snapshot/append JSONL; requires --follow, conflicts with --json. Redundant --jsonl is accepted.")],
    details: ["Follow uses the server cursor and a bounded ordered window, preserving same-ID amendments and repeated row occurrences. It never enables logging.",
      "--events emits version1 snapshots/appends with cursor and limit for observed-window reconstruction. Legacy row JSONL cannot express removals or resets exactly; neither mode promises lossless history between polls.",
      "Follow limit is1–2000, default200. Polling is serial and cancellable; SIGINT exits130 and SIGTERM143. Malformed/oversized/unavailable responses stop without a fabricated empty snapshot or retry.",
      "Nested history pages the derived index and get reads one canonical row; explain reads recorded decisions; rebuild-index and index-status touch the local derived index and retain separate declarations."],
    usage: "ocx logs [--provider <name>] [--model <id>] [--status <code>] [--conversation <id>] [--account <label>] [--classifier-stage <all|stage1|stage2>] [--limit <n>] [--follow] [--json|--jsonl]; ocx logs --follow --events [--limit <1-2000>]" }),

  capability("storage report", "Disk usage under CODEX_HOME, with the log-guard protection report.", {
    mutates: false, json: "payload", routes: [get("/api/storage")], flags: [jsonFlag("Emit the storage report as JSON.")],
    bannerLines: ["ocx storage                 Storage report (default subcommand)"], usage: "ocx storage report [--json]", details: [] }),
  capability("storage cleanup", "Preview or delete the oldest archived sessions by percentage.", {
    mutates: true, json: "payload", routes: [post("/api/storage/cleanup/preview"), post("/api/storage/cleanup")],
    flags: [numeric("--percent", "Portion of the oldest archived sessions to target (0-100)."), text("--mode", "quarantine (recoverable from trash) or permanent."),
      toggle("--yes", "Required to actually delete; without it this is a preview."), jsonFlag("Emit the preview or result as JSON.")],
    details: ["Without `--yes` it prints what WOULD be freed and exits 0 having changed nothing.",
      "There is no interactive confirmation: a prompt an agent can answer is not a safety boundary.",
      "`--mode quarantine` moves files to trash, so `storage trash restore` can undo it; `permanent` cannot be undone."],
    usage: "ocx storage cleanup --percent <0-100> [--mode <quarantine|permanent>] [--yes] [--json]" }),
  capability("storage trash", "List quarantined cleanup batches, or restore one.", {
    mutates: true, json: "payload", routes: [get("/api/storage/trash"), post("/api/storage/trash/restore")],
    flags: [toggle("--yes", "Required for restore, which moves files and reconciles database rows."), jsonFlag("Emit the trash list or restore result as JSON.")],
    details: ["Restore fails with a named 409 when the destination already exists, rather than overwriting it.",
      "Mixed family: list/default reads quarantine batches; restore moves files and reconciles database rows only with --yes."],
    usage: "ocx storage trash [list] [--json] | ocx storage trash restore <entry-id> --yes [--json]" }),
  capability("storage policy", "Show, change, or run the automatic archived-session cleanup policy.", {
    mutates: true, json: "payload", routes: [get("/api/storage/cleanup-policy"), put("/api/storage/cleanup-policy"), post("/api/storage/cleanup-policy/run")],
    flags: [text("--enabled", "true or false."), numeric("--percent", "Portion of oldest archived sessions each run targets."), text("--mode", "quarantine or permanent."),
      text("--schedule", "startup, daily, weekly, or manual."), toggle("--yes", "Required for `policy run`, which deletes immediately."),
      jsonFlag("Emit the policy or run state as JSON.")],
    details: ["`policy set` never enables implicitly: omitting `--enabled` keeps the stored value.", "`policy run` forces a run regardless of schedule, so it needs `--yes`.",
      "Mixed family: show/default reads; set persists submitted fields; run requires --yes and starts immediate cleanup. At least one setting is required by set."],
    usage: "ocx storage policy [show] [--json] | ocx storage policy set [--enabled <true|false>] [--percent <1-100>] [--mode <quarantine|permanent>] [--schedule <startup|daily|weekly|manual>] [--json] | ocx storage policy run --yes [--json]" }),
  capability("storage ledger", "Show, analyze, print or restore the compressed request history.", {
    mutates: true, json: "payload",
    flags: [toggle("--yes", "Required for restore, which rewrites usage.jsonl."),
      toggle("--ignore-running", "Restore although another OpenCodex command may be writing to the history."), jsonFlag("Emit the status, field breakdown, or restore result as JSON.")],
    details: ["Works on the files in the OpenCodex home; no management HTTP. Status, fields, and print also work while the proxy runs.",
      "Fields streams the history and reports per-field byte and line counts using only static schema field names, never emitting field values or dynamic keys.",
      "Restore puts all rows back into one plain usage.jsonl. It refuses while the proxy or an `ocx batch` runs, and without --yes it only says what it would do. Run it before going back to a version that cannot read compressed history.",
      "Print writes the whole history to standard output, one JSON row per line, whether or not it is compressed."],
    usage: "ocx storage ledger [status] [--json] | ocx storage ledger fields [--json] | ocx storage ledger print | ocx storage ledger restore [--yes] [--ignore-running] [--json]" }),

  capability("inspect config", "The effective merged configuration the proxy is running.", {
    mutates: false, json: "payload", routes: [get("/api/config")], flags: [jsonFlag("Emit the config as JSON.")] }),
  capability("inspect catalog", "The generated model catalog served to clients.", {
    mutates: false, json: "payload", routes: [get("/api/catalog")], flags: [jsonFlag("Emit the catalog as JSON.")] }),
  capability("inspect routing-analytics", "Aggregate routing outcomes per provider and model.", {
    mutates: false, json: "payload", routes: [get("/api/routing-analytics")], flags: [jsonFlag("Emit the analytics payload as JSON.")] }),
  capability("inspect pacing", "Request-pacing state for one provider or all of them.", {
    mutates: false, json: "payload", routes: [get("/api/provider-request-pacing")],
    flags: [text("--name", "Restrict to one provider; omitted means every provider."), jsonFlag("Emit the pacing state as JSON.")],
    details: ["An unknown provider name is a 404 rather than an empty result."] }),
  capability("inspect key-providers", "Providers that authenticate with an API key rather than OAuth.", {
    mutates: false, json: "payload", routes: [get("/api/key-providers")], flags: [jsonFlag("Emit the provider list as JSON.")] }),
  capability("inspect codex-prompt", "The Codex system prompt state, or the prompt text itself.", {
    mutates: false, json: "payload", routes: [get("/api/codex-prompt"), get("/api/codex-prompt/text")],
    flags: [toggle("--text", "Print the prompt body verbatim instead of its metadata."), jsonFlag("Emit the prompt metadata as JSON.")],
    details: ["Read-only by design: the six mutating prompt routes require a dashboard session."] }),
  capability("inspect client-config", "The generated configuration snippet for a supported client.", {
    mutates: false, json: "payload", routes: [get("/api/client-config")],
    flags: [text("--client", "Required client id; the route names every accepted value on error."), jsonFlag("Emit the snippet payload as JSON.")] }),
  // GET only, permanently. The POST spends the operator identity and requires a dashboard
  // session precisely so an agent cannot answer that question for them.
  capability("inspect star", "Whether this repository is starred by the signed-in GitHub account.", {
    mutates: false, json: "payload", routes: [get("/api/github/star")], flags: [jsonFlag("Emit the star status as JSON.")],
    details: ["Starring is never available from the CLI; the verb says so rather than offering a flag that cannot work."] }),
  capability("inspect windows-tray", "Windows tray helper state.", {
    mutates: false, json: "payload", routes: [get("/api/windows-tray")], flags: [jsonFlag("Emit the tray state as JSON.")] }),

  capability("system codex-app-server", "Codex app-server reachability and process state, as the dashboard sees it.", {
    mutates: false, json: "payload", routes: [get("/api/system/codex-app-server")], flags: [jsonFlag("Emit the app-server state as JSON.")],
    details: ["The GUI reads this state directly; without a verb an agent could not tell whether the Codex app-server was reachable at all."],
    usage: "ocx system codex-app-server [--json]" }),
  capability("system codex-cli-update check", "Inspect a configured Codex CLI candidate and its ownership provenance.", {
    mutates: false, json: "envelope", flags: [jsonFlag("Emit the redacted provenance report as JSON.")],
    details: ["Proof-bound published-launcher context authenticates the configured candidate snapshot, not successful Codex execution; the selection is attested only when the runtime resolver picks the same canonical path, and even then this check reports rather than admits a runtime.",
      "On Windows this first slice performs no candidate or configuration filesystem I/O: only a proof-captured absolute environment candidate can receive lexical app-bundle or version-manager labels; every other Windows candidate fails closed.",
      "Makes no package-registry request.", "Does not execute Codex or npm, install or repair software, control a process, or write configuration or cache state."],
    usage: "ocx system codex-cli-update check [--json]" }),
  capability("system codex-cli-update attest", "Observe the selected or explicitly named Windows npm Codex installation files without enabling updates.", {
    mutates: false, json: "envelope",
    flags: [text("--candidate", "Absolute npm codex.cmd or package bin/codex.js path; all four paths are all-or-none."),
      text("--npm-prefix", "Absolute prefix containing node_modules/@openai/codex."), text("--npm-cli", "Absolute node_modules/npm/bin/npm-cli.js path."),
      text("--node", "Absolute node.exe path; observed, never executed."), jsonFlag("Emit the path-free installation identity observation.")],
    details: ["Opt-in Windows x64 local-volume inspection using held native file handles; refuses reparse points, active writers and unsupported layouts.",
      "Without explicit paths, the proof-bound launcher snapshot identifies the selected candidate: the configured CODEX_CLI_PATH or the first codex on the captured PATH, with an OpenCodex wrapper resolving to its codex.opencodex-real backing. Discovery only proposes paths; the held-handle observation remains the authority.",
      "Success binds observed file identities and bytes, not selected-runtime admission or installer ownership.",
      "selectionAttested, managed and applyAllowed remain false. The digest is an observation, not a durable update permit.",
      "Does not run the named Codex/npm/Node files, query a registry, install software, control processes or persist state."],
    usage: "ocx system codex-cli-update attest [--candidate <absolute-path> --npm-prefix <absolute-path> --npm-cli <absolute-path> --node <absolute-path>] [--json]" }),
  capability("system codex-cli-update plan", "Dry-run a Codex CLI update and print the plan id binding the decision's evidence.", {
    mutates: false, json: "envelope",
    flags: [text("--channel", "Registry channel to resolve. Only the stable latest channel is offered."), jsonFlag("Emit the plan as JSON.")],
    details: ["Local counterpart of GET /api/codex/cli-update/plan: runs the same proof-bound plan builder without HTTP transport.",
      "Adds the three inputs check leaves out: an exact registry version with its sha512 integrity, a fail-closed process-table read, and a decision.",
      "The registry evidence is pinned to the official npm registry with project/user npm configuration isolated, so a redirected .npmrc cannot supply the answer.",
      "Installs nothing and mutates no application state; registry evidence is gathered under an isolated temporary npm root (npmrc, cwd, cache and logs) removed best-effort afterwards. A refusal is a normal dry-run answer and still exits 0.",
      "The plan id is a digest of the evidence; apply re-observes it before any mutation.",
      "Apply durably admits a bounded, same-user job before running; request IDs deduplicate retries and a conflicting payload is rejected. Unresolved records are retained rather than expired.",
      "An unreadable process table refuses rather than reading as no live session."],
    usage: "ocx system codex-cli-update plan [--channel latest] [--json]" }),
  capability("system codex-cli-update apply", "Apply a confirmed Codex CLI update as a durable job.", {
    mutates: true, json: "envelope",
    flags: [text("--plan-id", "Required 32-hex id from the current plan."), toggle("--yes", "Required confirmation."), text("--request-id", "Optional stable retry key."),
      jsonFlag("Emit the public job status.")],
    details: ["Local counterpart of POST /api/codex/cli-update/apply: invokes the same durable job owner with --yes confirmation; HTTP admission separately requires a current paired dashboard session on trusted loopback ingress, matching origin, CSRF and confirmed: true.",
      "The HTTP route accepts a standalone pairing only on the configured literal 127.0.0.1 or ::1 origin; localhost aliases, wildcard binds and connected-client roles use the local CLI --yes path instead.",
      "Admission is stored under the protected current-user config root before the installer can run.",
      "Exit 0 requires an applied job; refused, not_applied, ambiguous and pending duplicate jobs exit 1, including with --json.",
      "Only POSIX npm-global managed installs are currently supported; Windows, shims and other managers remain refused."],
    usage: "ocx system codex-cli-update apply --plan-id <32-hex> --yes [--request-id <key>] [--json]" }),
  capability("system codex-cli-update status", "Read a Codex CLI update job by opaque id.", {
    mutates: false, json: "envelope", flags: [jsonFlag("Emit the path-free job status.")],
    details: ["Local counterpart of GET /api/codex/cli-update/jobs/{jobId}: reads the same path-free job status without HTTP transport.",
      "Reads the protected job record directly; the job id is not an authorization credential."],
    usage: "ocx system codex-cli-update status <job-id> [--json]" }),
  capability("system codex-restart", "Restart the Codex app-servers, and the desktop app when its model picker predates the catalog.", {
    mutates: true, json: "payload", routes: [post("/api/system/codex-restart")],
    flags: [toggle("--yes", "Required: restarts the Codex app-servers, interrupting running turns, and fully quits and relaunches the operator's Codex desktop app when its model picker predates the current catalog or that cannot be determined, which may discard unsaved composer drafts, model-picker selections, and pending approval prompts."),
      jsonFlag("Emit the restart result as JSON.")],
    details: ["`sync --restart-codex` is not a substitute: it restarts only as a side effect after a catalog, cache, or changed configuration write, so it cannot restart a healthy install on request.",
      "Restarts the app-servers through the same module the CLI uses. The desktop app is quit and relaunched when its model picker predates the current catalog or this request changes the `model_catalog_json` binding, because the picker is built at launch; otherwise it is left running and respawns its own app-server, keeping unsaved client state. An unreadable desktop or catalog state falls back to the full restart. When the proxy itself runs inside the Codex app the desktop restart is refused, because restarting the app would kill the request.",
      "--yes is mandatory because this interrupts a running editor session and may discard unsaved composer drafts, model-picker selections, and pending approval prompts; it must never happen because an agent guessed a subcommand."],
    usage: "ocx system codex-restart --yes [--json]" }),

  capability("claude intercept start", "Start the local Claude interception pair on demand.", {
    mutates: true, json: "payload", routes: [post("/api/claude-intercept/start")], flags: [jsonFlag("Emit the management response as JSON.")],
    usage: "ocx claude intercept start [--json]", details: [] }),
  capability("claude desktop status", "Applied-vs-desired Claude Desktop state, including staleness, drift, and health.", {
    mutates: false, json: "payload", routes: [get("/api/claude-desktop/status")], flags: [jsonFlag("Emit the live status as JSON.")],
    details: ["Distinct from `claude desktop show`, which reports what this machine WOULD write; this reports what is actually in effect, which only the running proxy knows."],
    usage: "ocx claude desktop status [--json]" }),
  capability("claude desktop bind", "First-party: serve a Claude Desktop Code tab picker model with an opencodex route.", {
    mutates: true, json: "none", routes: [put("/api/claude-desktop/first-party-bindings")],
    details: ["Takes a picker model id (claude-sonnet-4-6) and a route in the Desktop route vocabulary (provider/model or native/<slug>); the route must be one the Desktop profile can offer.",
      "Only Claude Code traffic that reaches the proxy through the first-party intercept (Desktop's Code tab, the claude CLI) honours it; ocx claude and the public Messages endpoint are unaffected.",
      "The Desktop picker keeps Anthropic's label; the binding changes which model answers, starting with the next request."],
    usage: "ocx claude desktop bind <picker-model-id> <provider/model|native/slug>" }),
  capability("claude desktop unbind", "Remove a first-party Claude Desktop Code tab picker binding.", {
    mutates: true, json: "none", routes: [put("/api/claude-desktop/first-party-bindings")],
    details: ["Removing an id that is not bound is a no-op; the remaining bindings are printed."], usage: "ocx claude desktop unbind <picker-model-id>" }),
  capability("claude desktop picker status", "First-party picker mode: whether Claude Desktop's Code tab lists opencodex models, and what is missing if not.", {
    mutates: false, json: "payload", routes: [get("/api/claude-desktop/picker")], flags: [jsonFlag()],
    details: ["Reads the live picker when available; otherwise reports local offline picker state. JSON emits the picker DTO, not the enclosing API response. No trust mutation."],
    usage: "ocx claude desktop picker status [--json]" }),
  capability("claude desktop picker on", "Turn first-party picker mode on and remember the choice.", {
    mutates: true, json: "none", routes: [put("/api/claude-desktop/picker")],
    details: ["Needs a running proxy, first-party mode and macOS or Windows. The first time, the OS asks to trust a local certificate authority limited to claude.ai; when the server cannot show that prompt the command runs the trust step in this terminal.",
      "Claude Desktop then reaches the network through opencodex; fully quit and reopen Desktop afterwards."],
    usage: "ocx claude desktop picker on" }),
  capability("claude desktop picker off", "Turn first-party picker mode off, remove its Desktop egress profile and certificate trust, and remember the choice.", {
    mutates: true, json: "none", routes: [put("/api/claude-desktop/picker")],
    details: ["Works without a running proxy: the preference is saved and the picker profile and trust are removed locally."], usage: "ocx claude desktop picker off" }),
  capability("claude desktop picker trust", "Run the OS certificate trust step for picker mode in this terminal, then ask the server to finish enabling it.", {
    mutates: true, json: "none", routes: [get("/api/claude-desktop/picker"), put("/api/claude-desktop/picker")],
    details: ["The server removes trust this command added if the enable is refused; if the request is lost, trust is left alone and picker status tells what happened."],
    usage: "ocx claude desktop picker trust" }),

  capability("integration native", "Read native integration state or toggle Claude, Claude Desktop, Codex and Grok.", {
    mutates: true, json: "payload",
    routes: [get("/api/native-integrations"), put("/api/native-integrations/claude"), put("/api/native-integrations/claude-desktop"), put("/api/native-integrations/codex"),
      put("/api/native-integrations/grok")],
    flags: [jsonFlag("Emit the client rows or toggle result as JSON.")],
    details: ["Each on/off writes the Home's native switch, recording no route intent for the Home, and applies it through the client's runtime owner, including Claude Desktop's first-party transition; Children keep inheriting their saved default. Refused disables remain failures. On a Child it is refused with the exact Home command. Cursor status and local-installer are separate read-only subcommands; they do not toggle or install Cursor."],
    usage: "ocx integration native [list] [--json]; ocx integration native <claude|claude-desktop|codex|grok> <on|off> [--json]" }),
  capability("integration client", "Inspect and toggle file integrations and Aside profiles, read journals, and restore selected operations.", {
    mutates: true, json: "payload",
    routes: [get("/api/client-integrations"), get("/api/client-integrations/{clientId}"), get("/api/client-integrations/aside/profiles"),
      get("/api/client-integrations/aside/profiles/{profileId}"), get("/api/client-integrations/journal"), get("/api/client-integrations/aside/profiles/journal"),
      get("/api/client-integrations/aside/profiles/{profileId}/journal"), put("/api/client-integrations/{clientId}"), put("/api/client-integrations/aside/profiles"),
      put("/api/client-integrations/aside/profiles/{profileId}"), post("/api/client-integrations/restore"),
      post("/api/client-integrations/aside/profiles/{profileId}/restore")],
    flags: [text("--model-names", "Hermes/Command Code apply or overwrite only: alias or routed; omission preserves managed policy."),
      text("--client", "File integration ID, including gentle-shell; aside selects profiles."),
      text("--profile", "Aside account ID with --client aside, or Hermes profile name with --client hermes."), jsonFlag(),
      toggle("--overwrite-conflict", "Explicitly permit replacing a conflicting block."), text("--op", "Operation ID."),
      toggle("--confirm-drift", "Explicitly allow replacing edits made after the snapshot.")],
    details: ["status/show/list reads all clients, one client or Aside profiles. history/journal reads rollback records; expired snapshots stay visible.",
      "enable/disable requires --client; an omitted Aside --profile toggles all profiles. Each toggle is this Home's own decision, like the dashboard: once the Home uses route intent it is recorded so ocx sync keeps it, and linked Children keep their defaults (ocx route to <client> on|off changes those). --overwrite-conflict applies only to enable.",
      "restore requires --op; --client requires --profile, and only aside and hermes accept that selector. --confirm-drift is an explicit user waiver, never auto-retried. Use client preview or restore --preview to inspect a change, history remove --op ID --yes to retire a journal row, and sync --client aside to refresh managed profiles.",
      "on, off, recover, profiles and doctor work here as in ocx client, which also reaches clients without a managed file."],
    usage: "ocx integration client status [--client <id>] [--profile <id>] [--json]; ocx integration client history [--client <id>] [--profile <id>] [--json]; ocx integration client enable --client <id> [--profile <id>] [--overwrite-conflict] [--model-names <alias|routed>] [--json]; ocx integration client disable --client <id> [--profile <id>] [--json]; ocx integration client restore --op <opId> [--client <aside|hermes> --profile <id>] [--confirm-drift] [--json]" }),

  capability("sync", "Synchronize client catalogs, including Aside profiles and Pi through the running server's mutation owner.", {
    mutates: true, json: "payload", routes: [post("/api/client-integrations/aside/sync"), post("/api/client-integrations/pi/sync")],
    flags: [toggle("--overwrite-conflict", "Allow conflicting route materialization only for this explicit sync."),
      text("--overwrite-client", "Restrict takeover to one client; requires --overwrite-conflict."),
      toggle("--local-only", "Do not fan out the Home sync to linked Children."), jsonFlag("Emit the sync fan-out result as JSON."),
      toggle("--restart-codex", "Restart the Codex app-servers and fully quit and relaunch the Codex desktop app after a catalog, cache, or changed configuration write, on macOS, Linux and Windows."),
      toggle("--restart-app-server-only", "Restart only the Codex app-servers and leave the desktop app running; wins over --restart-codex when both are given."),
      toggle("--restart-desktop-app", "Deprecated alias of --restart-codex."),
      text("--expect-link", "Sync only when this machine is a connected Remote Link Child of this link id; otherwise exit 5 with nothing changed."),
      text("--expect-hub-key", "Sync only when this machine is a hub client connected with this API key id; otherwise exit 5 with nothing changed."),
      text("--child", "Fan out only to this link id; repeatable. Other links report not-selected."),
      text("--restart-children", "After each selected Child's sync, restart its Codex: app-server or codex (codex needs --yes); bare means app-server. Withheld per Child while a relayed model request is in flight."),
      toggle("--yes", "Confirms --restart-children=codex, which quits and relaunches the Codex app and ends live conversations on each selected Child.")],
    details: ["The Aside refresh uses the live server; other catalog synchronization also performs local work.",
      "An update in flight or an unavailable update/sync mutex refuses without changes: update-in-flight, exit 7. Another sync reports sync-in-progress, exit 1.",
      "A current Home catalog fans out to linked Children; --child <linkId> (repeatable) limits it to those links. Fan-out requests no Codex restart on a Child unless --restart-children[=app-server|codex] is given (codex also needs --yes); the Home then skips the restart, never the sync, for a Child with a model request in flight (restart-skipped:link-active), on Windows Children, and on ocx-child, and exits 6. A Child whose only route problems are optional clients (any client except Codex) is reported synced with reason optional-client-warnings and also exits 6. Applying changed Home settings may restart the Child's own OpenCodex client runtime.",
      "After a successful Home sync, a connected Child skipped during fan-out, a failed or timed-out Child, a synced Child whose requested restart did not certainly happen (restart-skipped:*, restart-unsupported:ocx-child, restart-not-run, restart-result-unknown), or an unreadable link store yields partial exit 6. Skipped connected Children and withheld restarts include an actionable hint; update an outdated ocx through its owning installer, with the Desktop tray as an option for Desktop installs. Intentional skips, including client-initiated links, --local-only, not-selected (outside --child) and child-busy (a Child operation holds the Child), keep their existing exit behavior.",
      "--expect-link/--expect-hub-key are checked under the lock that selects the sync path. A mismatch writes nothing, never falls back to local providers, exits 5, and ends stderr with {\"phase\":\"child_link_mismatch\"|\"hub_client_mismatch\",\"reason\":...}; reasons are disconnected, invalid_state, disconnect_pending, pending_operation, hub_client, link_client, other_link and other_key. Usage errors exit 2."],
    usage: "ocx sync [--expect-link <linkId> | --expect-hub-key <apiKeyId>] [--overwrite-conflict [--overwrite-client <id>]] [--local-only] [--json] [--restart-codex] [--restart-app-server-only] [--child <linkId>]... [--restart-children[=app-server] | --restart-children=codex --yes]" }),

  capability("api protocols", "Read the protocol contract version, API surfaces, protocol settings and feature vocabulary.", {
    mutates: false, json: "payload", routes: [get("/api/protocols")],
    flags: [text("--provider", "Add one configured provider's upstream wire and who decided it."), jsonFlag("Emit the GET /api/protocols body.")],
    usage: "ocx api protocols [--provider <name>] [--json]", details: [] }),

  capability("combo test", "Run one JEV decision probe through a decision method: TypeSafe, a System One row, or an opencodex model.", {
    mutates: true, json: "payload", routes: [get("/api/combos"), post("/api/combos/decision-test")],
    flags: [text("--combo", "Combo id whose saved decision method is probed and whose recursion rules apply."),
      text("--decision-provider", "Probe a jev-decision provider row (or jev for TypeSafe) instead of the saved method."),
      text("--decision-model", "Probe an opencodex-routed model instead of the saved method."),
      numeric("--decision-timeout", "Decision deadline in milliseconds (1000-120000)."), jsonFlag("Emit the probe result.")],
    details: ["--combo without an explicit decision override reads the saved combo first. The synthetic decision probe may spend a backend call; a failed-open receipt is not an applied decision."],
    usage: "ocx combo test [--combo <id>] [--decision-provider <provider|jev> | --decision-model <route>] [--decision-timeout <ms>] [--json]" }),
  capability("combo discover", "List configured System One decision rows and catalog models that look like decision services.", {
    mutates: false, json: "payload", routes: [get("/api/combos/decision-discovery")],
    flags: [text("--query", "Match catalog rows by this text instead of the built-in decision-model hint."), jsonFlag("Emit the discovery payload.")],
    details: ["Read-only: nothing is probed and no provider row is created."], usage: "ocx combo discover [--query <text>] [--json]" }),

  capability("api explain", "Preview the request path a model would take from one inbound API, computed from config.", {
    mutates: false, json: "payload", routes: [post("/api/protocols/plan")],
    flags: [{ name: "--model", value: "string", required: true, summary: "Model selector as a client would send it." },
      { name: "--inbound", value: "string", required: true, summary: "Inbound API: responses, chat or messages." },
      text("--feature", "Request feature key to judge; repeatable or comma-separated."), jsonFlag("Emit the ProtocolPlanV1 preview.")],
    details: ["A read-only POST: nothing is sent upstream, no combo state advances and the input is not logged."],
    usage: "ocx api explain --model <id> --inbound <responses|chat|messages> [--feature <key>[,<key>]]... [--json]" }),

  capability("db", "Inspect, verify, back up, restore, phase-manage, and export the unified ocx.db state store.", {
    mutates: true, json: "envelope",
    flags: [text("--reason", "Backup reason slug for `db backup`."), text("--for", "Target OpenCodex version for `db export`."),
      text("--contract", "Optional path to target update-contract.json for `db export`."),
      toggle("--dry-run", "Validate compatibility and render export checksums without writing files or changing phases."),
      toggle("--force", "Bypass adjacent-step phase transition guard in `db phase`."), jsonFlag()],
    details: ["Local operations against OPENCODEX_HOME without requiring a running proxy; status and verify are read-only.",
      "Credential stores are refused so secrets never enter ocx.db, WAL, or backups; restore saves a pre-restore snapshot and marks outbox dirty."],
    usage: "ocx db <status|verify|backup [--reason <name>]|restore <backup>|phase <store> <legacy|shadow|db|db_only> [--force]|export --for <version> [--contract <path>] [--dry-run]> [--json]" }),
];
