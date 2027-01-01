import type { Capability, CapabilityFlag, CapabilityRoute } from "./capability-types";

const get = (path: string): CapabilityRoute => ({ method: "GET", path });
const post = (path: string): CapabilityRoute => ({ method: "POST", path });
const patch = (path: string): CapabilityRoute => ({ method: "PATCH", path });
const remove = (path: string): CapabilityRoute => ({ method: "DELETE", path });

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const numeric = (name: string, summary: string): CapabilityFlag => ({ name, value: "number", summary });
const jsonFlag = (summary = "Emit the result as JSON."): CapabilityFlag => toggle("--json", summary);

const HUB_DETAILS = [
  "Existing remote-workspace status remains executor-local. These fixed reads use the selected management Hub; they do not create pairing grants, sessions or remote commands.",
  "Available empty lists succeed. Disabled Hub observations return explicit available:false and exit1; malformed or refused responses are not presented as empty success. Runtime reads can perform availability probes.",
];

type Options = Pick<Capability, "mutates" | "json" | "details">
  & Partial<Pick<Capability, "routes" | "flags">>;

function operation(path: string, args: string, summary: string, options: Options): Capability {
  const { mutates, json, routes = [], flags = [jsonFlag()], ...help } = options;
  const usage = `ocx ${path} ${args}`;
  return { command: path.split(" "), summary, usage, routes, flags, mutates, json, ...help };
}

/** Verified existing handlers only; local operations never claim management routes. */
export const ACCESS_REMOTE_CAPABILITIES: readonly Capability[] = [
  operation("disconnect", "[--keep-catalog] [--recover-config --yes] [--json] [--expect-link <linkId>] | ocx disconnect --orphaned-token --yes [--json]",
    "Disconnect a client or preserve orphaned token files for recovery.", {
    mutates: true, json: "payload",
    flags: [toggle("--keep-catalog", "Keep the connected client's catalog during ordinary disconnect."),
      toggle("--recover-config", "With --yes, snapshot current Codex artifacts and recover only evidenced owned keys; unknown ownership still refuses."),
      text("--expect-link", "Disconnect only when this machine is the connected Child of that link, or finish its unfinished disconnect once the connection is cleared; otherwise exit 5 with child_link_mismatch and change nothing."),
      toggle("--orphaned-token", "Preserve unowned service-token files in a private backup when disconnected."),
      toggle("--yes", "Explicitly confirm --recover-config or --orphaned-token recovery."), jsonFlag("Emit the local result and backup location as JSON.")],
    details: ["Orphan recovery requires a disconnected durable state, no pending connect or disconnect, no Hub or admission-secret use, no installed or unverified service, and verified absence of a client runtime. It preserves rather than deletes token files and does not establish their ownership.",
      "If refused, inspect the bind, API keys, token environment and service status; manage a Hub secret through its service. Stop OpenCodex and move saved files back only when their original names are absent. Never print their contents."] }),

  operation("hub disable", "[--revoke-clients --client-key <id> ...] [--json]", "Return a hub to standalone in one validated config write.", {
    mutates: true, json: "envelope",
    flags: [toggle("--revoke-clients", "Revoke only explicitly selected saved client key IDs."),
      text("--client-key", "Exact saved key ID to revoke; repeatable, requires --revoke-clients."), jsonFlag("Emit the result and restart guidance as JSON.")],
    details: ["Removes hub, unauthenticatedLoopbackListener, runtimeRole and hostname atomically after validation; non-hub roles refuse without changes.",
      "Existing keys have no verified client origin. Names never select keys; --revoke-clients requires exact --client-key IDs when keys exist. Unselected keys remain.",
      "Prints only safe key metadata, never plaintext keys or pending rotations. Restart advice is informational; the running proxy and external publishing are unchanged."] }),

  operation("access key", "list [--json]", "Manage API access keys and inspect masked metadata.", {
    mutates: true, json: "payload",
    routes: [get("/api/keys"), post("/api/keys"), patch("/api/keys"), remove("/api/keys"), post("/api/keys/rotate"), post("/api/keys/rotate/commit"), remove("/api/keys/rotate")],
    details: ["Mixed family: list/get read masked metadata; scope edits, revocation and rotation change authorization.",
      "Creation and rotation initiation return plaintext secrets once and are human-only handoffs. Ask the operator to perform them in their terminal or dashboard; never capture the returned credential.",
      "Use the separately documented safe follow-up leaves. keys and top-level api-key are aliases."] }),
  operation("access key list", "[--json]", "List masked access keys, usage, endpoints and pending rotations.", {
    mutates: false, json: "payload", routes: [get("/api/keys")], details: ["No plaintext secret is returned by the list route."] }),
  operation("access key get", "<id-or-name> [--json]", "Read one masked key and its access scope.", {
    mutates: false, json: "payload", routes: [get("/api/keys")], details: ["Case-insensitive ID takes precedence over name; ambiguous names are refused."] }),
  operation("access key set",
    "<id-or-name> [--allow-provider <name>]... [--allow-model <id>]... [--clear] [--disable|--enable] [--expires <instant|never>] [--budget <metric>:<limit>/<period>[@<target>]]... [--clear-budgets] [--accept-missing-usage] [--json]",
    "Replace selected scope dimensions, lifecycle and budgets of a key.", {
    mutates: true, json: "payload", routes: [get("/api/keys"), patch("/api/keys")],
    flags: [text("--allow-provider", "Provider scope; repeatable, replaces that dimension."), text("--allow-model", "Model scope; repeatable, replaces that dimension."),
      toggle("--clear", "Clear both dimensions; submitted allow options then override their dimension."),
      toggle("--disable", "Suspend the key; it is refused like an unknown key."), toggle("--enable", "Re-admit a disabled key."),
      text("--expires", "ISO 8601 expiry instant with Z or an offset, such as 2027-01-31T00:00:00Z, or never to clear it; a bare date is refused."),
      text("--budget", "<usd|tokens|requests>:<limit>/<day|week|month|total>[@<model>|@provider=<name>]; repeatable, replaces the budget list."),
      toggle("--clear-budgets", "Remove every budget of the key."),
      toggle("--accept-missing-usage", "Accept that usage lost in a restart is not counted, and reopen the budgets it closed."), jsonFlag()],
    details: ["At least one scope, lifecycle or budget option is required. Unspecified fields are preserved; this command does not rename keys."] }),
  operation("access key rotate commit", "<id> <rotation-id> [--json]", "Commit a pending key rotation.", {
    mutates: true, json: "payload", routes: [post("/api/keys/rotate/commit")],
    details: ["Use IDs from the human-authorized rotation. Commit only after the client accepts the replacement; the old credential is retired."] }),
  operation("access key rotate abort", "<id> <rotation-id> [--json]", "Abort a pending key rotation.", {
    mutates: true, json: "payload", routes: [remove("/api/keys/rotate")],
    details: ["Use IDs from the human-authorized rotation. Abort discards the pending replacement credential."] }),
  operation("access key remove", "<id> --yes [--json]", "Revoke one API access key.", {
    mutates: true, json: "payload", routes: [remove("/api/keys")],
    flags: [{ name: "--yes", value: "boolean", summary: "Required confirmation before revoking the key.", required: true }, jsonFlag()],
    details: ["Uses the exact ID, not name resolution; delete is an alias."] }),
  operation("access endpoints", "[--json]", "Read endpoint URLs from the access-key metadata.", {
    mutates: false, json: "envelope", routes: [get("/api/keys")],
    details: ["Projects only baseUrl, endpoint and fields ending in Endpoint; use key list for the full metadata payload."] }),
  operation("access models", "[--json]", "Read the public external-model catalog.", {
    mutates: false, json: "payload",
    details: ["Data-plane GET /v1/models via the runtime client; differs from management models live. The routes field indexes management API routes only."] }),
  operation("access test", "<model> [--protocol <chat|responses|messages>] [--api-key-stdin] [--json]", "Send a small inference request through the selected protocol.", {
    mutates: true, json: "envelope",
    flags: [text("--protocol", "chat | responses | messages; default chat."), jsonFlag(),
      toggle("--api-key-stdin", "Read one explicit data key from bounded piped stdin; no secret argv/env or management/enrolled-key fallback.")],
    details: ["Data-plane model POSTs are not management routes. The request may spend provider quota; run only for an explicitly authorized model probe. Legacy unkeyed behavior/JSON remains unchanged.",
      "Explicit-key mode first sends a credentialless malformed-body control to the same protocol endpoint. Only the native key-required401 permits one16-token keyed request. Authless/unrecognized targets refuse before inference.",
      "Version1 selected-key JSON reports control/request observations and a safe text/completion/usage projection. Limited output stays limited; neither control nor response certifies billing identity, key scopes or atomic policy stability.",
      "Keys use explicit bounded stdin and printableASCII input compatible with issued keys. Same-target identity checks, deadlines, redirect refusal, exact-key redaction and cancellation apply; no retries or fallback credential."] }),

  { command: ["remote-workspace", "hub", "status"], usage: "ocx remote-workspace hub status [--json]", summary: "Read Hub devices, runtime availability and sessions.",
    routes: [get("/api/remote-workspace")], flags: [jsonFlag("Emit one validated task result as JSON.")], mutates: false, json: "payload", details: [...HUB_DETAILS] },
  { command: ["remote-workspace", "hub", "runtimes"], usage: "ocx remote-workspace hub runtimes [--json]", summary: "Read Codex, Claude and Pi availability on the Hub.",
    routes: [get("/api/remote-workspace/runtimes")], flags: [jsonFlag("Emit one validated task result as JSON.")], mutates: false, json: "payload",
    details: [...HUB_DETAILS] },
  { command: ["remote-workspace", "hub", "sessions"], usage: "ocx remote-workspace hub sessions [--json]", summary: "Read Hub sessions and their public recent events.",
    routes: [get("/api/remote-workspace/sessions")], flags: [jsonFlag("Emit one validated task result as JSON.")], mutates: false, json: "payload",
    details: [...HUB_DETAILS] },

  { command: ["access", "key", "rename"], usage: "ocx access key rename <id-or-name> <name> [--json]",
    summary: "Rename an unambiguously selected API key while preserving its scopes.", routes: [get("/api/keys"), patch("/api/keys")],
    flags: [jsonFlag("Emit the command result as JSON.")], mutates: true, json: "payload",
    details: ["Resolves a unique ID/name from the pinned management roster and sends only id/name. Duplicate-ID ambiguity is refused; no plaintext, scope clear, rotation or deletion is involved.",
      "Name follows existing trimmed nonempty64-unit/control-character rules. Resolution is not revision CAS; API-key root alias shares the operation."] },
  { command: ["access", "audio", "transcribe"],
    usage: "ocx access audio transcribe <file> --model <gpt-4o-transcribe|gpt-4o-mini-transcribe|whisper-1|gpt-transcribe|gemini-transcribe-1> --api-key-stdin [--json]",
    summary: "Transcribe an explicitly chosen bounded audio file with a supplied data key.", routes: [],
    flags: [{ name: "--model", value: "string", summary: "Required supported transcription model; no silent model fallback.", required: true },
      { name: "--api-key-stdin", value: "boolean", summary: "Required bounded explicit data key on piped stdin; no management/enrolled-key substitution.", required: true },
      jsonFlag("Emit the command result as JSON.")],
    mutates: true, json: "payload",
    details: ["Fixed data-plane POST /v1/audio/transcriptions with file/model/response_format=json. May use provider quota; requires explicit upload/inference authority.",
      "File must be nonempty regular input≤25,000,000bytes; multipart≤32MiB, response≤2MiB, request130s. Only the requested text result is returned, with exact supplied-key redaction.",
      "Audio uses its own explicit-key admission, including on an otherwise authless model listener. No generic model control, retries, secret argv/env or redirect following."] },
  { command: ["access", "audio", "live-check"], usage: "ocx access audio live-check --model <id> --api-key-stdin [--json]",
    summary: "Check actual live-session readiness, then close the connection.", routes: [],
    flags: [{ name: "--model", value: "string", summary: "Required live model; sent to the existing live route.", required: true },
      { name: "--api-key-stdin", value: "boolean", summary: "Required bounded printableASCII key, encoded only in the established audio subprotocol.", required: true },
      jsonFlag("Emit the command result as JSON.")],
    mutates: true, json: "envelope",
    details: ["Fixed data-plane WebSocket /v1/live with the existing audio key carrier and session.update, then session.close. It contacts upstream and may incur provider usage; no microphone, audio upload, tool execution or voice-roundtrip claim.",
      "Version1 report distinguishes readiness from confirmed normal close. Socket-open alone is not ready.15s readiness,2s close deadline; stuck/abnormal closure remains unverified/nonzero, with local socket termination.",
      "No raw frames/session IDs/encoded credentials are printed. NativeWebSocket redirect refusal is verified separately from HTTP upload behavior."] },

  { command: ["link", "check"], usage: "ocx link check (--link-id <id> | --all) [--no-wait] [--json]",
    summary: "Read each Home-initiated Child's installed version, install kind and update route.",
    routes: [post("/api/link/children/operations"), get("/api/link/children/jobs/{jobId}")],
    flags: [text("--link-id", "Link id to check; repeatable, up to 64."), toggle("--all", "Check every link in the Home's store."),
      toggle("--no-wait", "Print the queued job and return without polling it."), jsonFlag("Emit the ocx.link.child-job/1 document as JSON (always JSON).")],
    mutates: true, json: "payload",
    details: ["Requires loopback admin authority on the Home. Starts one observe job; the CLI polls it every 2 s and prints the final ocx.link.child-job/1 document. Exit 0 when every item succeeded, 6 when an item is busy, offline, refused, owner-action or unsupported, 1 on a failure, 4 when the link is unknown or the Home predates Child operations, 5 on a conflict: the link already has an operation running, the Home has no links, or the command ran on a Child.",
      "On a full installation the Home asks the Child for a read-only update plan (update --plan). An npm Child without a census pair runs it through its ocx shim, so the launcher's ordinary bootstrap (sync-guard bookkeeping, Bun resolution) runs first, as for any pinned sync; the gated script disables the Desktop handoff. On an npm or pnpm Child served through its census pair it also runs node --version (bounded to 10 s, read-only) to report whether the package launcher can apply an update. Writes the Home's Child observation cache.",
      "Checks up to three Children at once. Each update plan call has a 60 s budget. A full POSIX installation older than 2.97.0 needs one more read-only call for its version. One operation per link per running Home.",
      "On a Home-initiated link to a lightweight ocx-child on macOS or Linux, the Home reads status over SSH and records a verified relay build separately. The status block of an ephemeral link still shows installedVersion as null. Windows ocx-child and Child-initiated links receive no SSH check."] },
  operation("link update", "(--link-id <id> | --all) --yes [--no-wait] [--json]", "Update a Home-initiated Child's OpenCodex to this Home's version.", {
    mutates: true, json: "payload", routes: [post("/api/link/children/operations"), get("/api/link/children/jobs/{jobId}")],
    flags: [text("--link-id", "Home-initiated link to update; repeatable, up to 64."),
      toggle("--all", "Every link in the Home's store, one Child at a time; Child-initiated links report unsupported."),
      { name: "--yes", value: "boolean", required: true, summary: "Confirm that updating a Child may restart its runtime and interrupt relayed turns." },
      toggle("--no-wait", "Print the queued job and return."), jsonFlag("Emit the ocx.link.child-job/1 document (always JSON).")],
    details: ["For full installations the Home confirms the link with a pinned sync --expect-link, then runs ocx update --plan through the served entry. It uses the link's pinned SSH trust and applies the plan with --yes, --expect-plan and --not-after set to 120 s after the plan on the Child's clock. npm and pnpm installs apply through their Node launcher; Bun installs plan and apply on their served Bun entry. The target is always this Home's version; the Child refuses a downgrade.",
      "Full installations below 2.97.0 receive no update command. From 2.93.0 they still get the identity sync and report owner-action legacy-ocx. GOAT-managed Children report unsupported or owner-action. Full Windows Children refuse orchestrated apply (unsupported windows-apply). An update of a full installation restarts OpenCodex and ends its relayed turns. A pinned sync follows a successful, failed or rolled-back full update. An unknown result is recorded without a retry or resync. Recheck with ocx link check.",
      "For a connected lightweight ocx-child on macOS or Linux, an operator-requested update can replace the managed binary in place (replant) using a verified build and restart its relay. A busy link normally blocks replacement. Windows ocx-child requires owner action. Automatic jobs never replant.",
      "Exit 0 all succeeded or up-to-date (with --no-wait: the job was accepted and may still be running), 6 partial (including a kept update whose follow-up sync failed), 1 failed, uncertain or an unknown state, 5 another operation holds the link, the only link named was started from the Child, the Home has no links or the command ran on a Child, 4 the link is unknown or the Home lacks Child operations. On a Home not bound to loopback it exits 1: these operations are not available there, and the dashboard has no controls for them."] }),
  operation("link sync",
    "(--link-id <id> | --all) [--no-wait] [--json] | ocx link sync --link-id <id> (--restart-app-server-only | --restart-codex --yes) [--ignore-activity] [--no-wait] [--json]",
    "Run the pinned catalog and settings sync on Home-initiated Children.", {
    mutates: true, json: "payload", routes: [post("/api/link/children/operations"), get("/api/link/children/jobs/{jobId}")],
    flags: [text("--link-id", "Home-initiated link to sync; repeatable, up to 64, exactly one with a restart."),
      toggle("--all", "Every link in the Home's store, three at a time; refused with a restart."),
      toggle("--restart-app-server-only", "Also restart the Child's Codex app-servers after the sync writes."),
      toggle("--restart-codex", "Also quit and relaunch the Child's Codex desktop app; ends live turns."), toggle("--yes", "Confirms --restart-codex."),
      toggle("--ignore-activity", "Restart even while the Child is busy or held; ends its running work (operator override, never automatic)."),
      toggle("--no-wait", "Print the queued job and return."), jsonFlag("Emit the ocx.link.child-job/1 document (always JSON).")],
    details: ["The same sync --expect-link the ocx sync fan-out runs, gated at 2.93.0. Restart flags are refused on Windows and ignored by ocx-child; the item reports restart unsupported.",
      "A restart needs one --link-id (--all is refused) and --restart-codex needs --yes. The sync runs first; the restart then goes out as a second pinned sync and is withheld (restart skipped, reason restart-skipped:link-active) while a relayed model request for that Child is in flight. A restarting call whose result is unknown ends uncertain (restart-result-unknown).",
      "--ignore-activity restarts past that check and past held link WebSocket activity (ocx link status, child.holds); the job records ignoreActivity: true and the Home logs the link id and its in-flight count. Platform and Child-kind refusals still apply, and no automatic path sets it.",
      "Exit codes as for ocx link update; a withheld or unconfirmed restart exits 6 or 1. A sync whose optional clients (any client except Codex) reported route warnings succeeds with reason optional-client-warnings and exits 6."] }),
  operation("link restart-codex", "--link-id <id> [--scope app-server|codex] --yes [--ignore-activity] [--no-wait] [--json]",
    "Restart Codex on one Home-initiated Child so it reloads the catalog.", {
    mutates: true, json: "payload", routes: [post("/api/link/children/operations"), get("/api/link/children/jobs/{jobId}")],
    flags: [{ name: "--link-id", value: "string", required: true, summary: "Home-initiated link." },
      text("--scope", "app-server (default) or codex (also relaunches the desktop app)."),
      { name: "--yes", value: "boolean", required: true, summary: "Confirms that running Codex turns on the Child end." },
      toggle("--ignore-activity", "Restart even while the Child is busy or held; ends its running work (operator override, never automatic)."),
      toggle("--no-wait", "Print the queued job and return."), jsonFlag("Emit the ocx.link.child-job/1 document (always JSON).")],
    details: ["A pinned sync, then a second pinned sync with the restart flag; works on full Children from 2.93.0. app-server scope leaves the Codex desktop app's own app-server running. While a relayed model request for that Child is in flight nothing is sent and the item is busy (restart-skipped:link-active), unless --ignore-activity overrides that check.",
      "Refused on Windows Children (unsupported windows-restart) and reported unsupported for ocx-child. The codex scope needs a logged-in GUI session on the Child; its outcome is requested, not confirmed. Exit codes as for ocx link update."] }),
  operation("link capture start", "[--minutes <1-60>] [--json]", "Open a short window in which this machine's link tunnels log sanitized SSH diagnostics.", {
    mutates: true, json: "envelope",
    flags: [numeric("--minutes", "Window length, 15 by default and 60 at most; starting again while open moves the expiry."), jsonFlag("Emit the capture status as JSON.")],
    details: ["A local file operation under <OPENCODEX_HOME>/link/ssh-capture/ on a Home or a Child; it needs no running proxy and no admin token, and no sync, management route or remote input can start it. While the window is open, the next ssh attempt of each Home (-R) or Child (-L) tunnel runs with LogLevel=DEBUG1; an already connected tunnel keeps its level until it reconnects.",
      "Every stderr line passes an allowlist of OpenSSH line shapes before it is stored: host names, addresses, users, ports, paths, keys, fingerprints, commands and server messages become fixed placeholders and an unknown line is stored only as the category unrecognized. One file per window, at most 1 MiB, deleted 72 h after its last write; at most four files are kept, the oldest deleted first. Admission is unchanged and lines ssh prints only above LogLevel=ERROR are kept out of the failure classification; an unrecognized line such as a server banner still counts and can change the reported cause."] }),
  operation("link capture stop", "[--json]", "Close the SSH capture window; capture files stay until their retention passes.", {
    mutates: true, json: "envelope", flags: [jsonFlag("Emit the capture status as JSON.")],
    details: ["Removes only the control file, so nothing more is stored and the next tunnel attempt runs ssh with LogLevel=ERROR again. Capture files are kept for sharing and deleted 72 h after their last write; status and later starts apply that retention."] }),
  operation("link capture status", "[--json]", "Show whether SSH capture is on, its expiry and the retained capture files.", {
    mutates: true, json: "envelope", flags: [jsonFlag("Emit the capture status as JSON.")],
    details: ["Reads the local capture directory. It also applies retention: capture files 72 h past their last write and an expired control file are deleted, and the count is reported as removed."] }),
  operation("link policy",
    "[--updates off|notify|auto-when-idle] [--catalog-fanout auto|manual] [--child-codex-restart never|app-server-when-idle] [--idle-after-minutes <1-60>] [--json]",
    "Read or change how this Home keeps its Children current.", {
    mutates: true, json: "payload", routes: [get("/api/link/children/policy"), { method: "PUT", path: "/api/link/children/policy" }],
    flags: [text("--updates", "off, notify, or auto-when-idle (default)."), text("--catalog-fanout", "auto (default) or manual."),
      text("--child-codex-restart", "never (default) or app-server-when-idle."),
      numeric("--idle-after-minutes", "Minutes without a relayed model request before a Child counts as idle; default 10."), jsonFlag("Emit {policy, warning} as JSON.")],
    details: ["Without flags it reads the policy; with flags it changes only those knobs. Stored in <configDir>/link/child-policy.json on the Home, never in config.json. An invalid file turns automatic catalog fan-out and updates off; saving merges onto that, so pass --catalog-fanout auto and an --updates mode to turn them back on.",
      "--updates stores the update mode only; this release starts no automatic update (notify and auto-when-idle take effect when the automatic update sweep ships). Catalog fan-out syncs Home-initiated Children 60 s after a Home catalog change; it restarts Codex on a Child only with app-server-when-idle, and only while that Child is idle. A Home without links runs none of it."] }),
  operation("link routes", "--link-id <id> [--json]", "List the SSH routes a Home-initiated link may use, in the order the Home tries them.", {
    mutates: false, json: "payload", routes: [get("/api/link/{id}/routes")],
    flags: [{ name: "--link-id", value: "string", required: true, summary: "Home-initiated link id." }, jsonFlag("Emit {linkId, pin, routes} as JSON.")],
    details: ["Requires loopback admin authority on the Home, like ocx link reconnect; the local control socket does not serve it. The pin is the link's own alias: its host key is the one every route must present, and it is always in the list. A link with one route lists its alias only. Read ocx link status for the route in use and since when."] }),
  operation("link routes add", "--link-id <id> --route <alias> [--position <n>] [--json]",
    "Add an SSH route to a Home-initiated link after proving the link's pinned host key over it.", {
    mutates: true, json: "payload", routes: [post("/api/link/{id}/routes")],
    flags: [{ name: "--link-id", value: "string", required: true, summary: "Home-initiated link id." },
      { name: "--route", value: "string", required: true, summary: "SSH host alias or destination of the new route." },
      numeric("--position", "Index in the list; by default just before the alias, so direct routes come first and the alias stays last."),
      jsonFlag("Emit {linkId, pin, routes} as JSON.")],
    details: ["The Home first checks that its link known_hosts file trusts only the link's recorded key for the alias (every entry for it, in any case or hashed by an older release, carries that key), then connects over the new route with strict checking against that one key and stores the route only if the same machine answers. Refusals: route_unproven with a cause (hostkey, auth, forward, transient), pin_mismatch, trust_file_unexpected, link_changed, pin_changed, route_exists, route_limit (8 routes), link_operation_in_progress (removal or a Child job holds the link), link_retirement_pending (an unfinished removal of the link holds it; finish that revoke first). Exit 5 on a refusal, 4 for an unknown link, 1 when the routes were stored but the running proxy did not apply them (routes_stored_reload_failed; ocx link routes --link-id <id> reads what was stored).",
      "Adding a route does not move a running tunnel; the Home tries the list in order from the next connection on (ocx link reconnect starts one now). Requires loopback admin authority on the Home."] }),
  operation("link routes remove", "--link-id <id> --route <alias> [--json]", "Remove an SSH route from a Home-initiated link.", {
    mutates: true, json: "payload", routes: [post("/api/link/{id}/routes")],
    flags: [{ name: "--link-id", value: "string", required: true, summary: "Home-initiated link id." },
      { name: "--route", value: "string", required: true, summary: "Route to remove." }, jsonFlag("Emit {linkId, pin, routes} as JSON.")],
    details: ["The alias is the link's pin and cannot be removed (route_is_pin). Removing the route the tunnel uses restarts the tunnel on the remaining list; removing the last extra route returns the link to one route. Exit 4 for an unknown link or route (link_not_found, route_not_found), 5 on a refusal (route_is_pin, link_operation_in_progress, link_retirement_pending: an unfinished removal of the link holds it), 1 when the routes were stored but the running proxy did not apply them (routes_stored_reload_failed). Requires loopback admin authority on the Home."] }),
  operation("link routes order", "--link-id <id> --routes <alias,alias,...> [--json]", "Reorder a Home-initiated link's SSH routes.", {
    mutates: true, json: "payload", routes: [post("/api/link/{id}/routes")],
    flags: [{ name: "--link-id", value: "string", required: true, summary: "Home-initiated link id." },
      { name: "--routes", value: "string", required: true, summary: "The current routes, comma separated, in the new order." },
      jsonFlag("Emit {linkId, pin, routes} as JSON.")],
    details: ["The list must name exactly the current routes (route_order_mismatch otherwise), so no route enters unproven. While an unfinished removal of the link holds it, the reorder is refused (link_retirement_pending); finish that revoke first. A reorder does not move a running tunnel. Requires loopback admin authority on the Home."] }),
  operation("link operations", "[--operation-id <id>] [--json]", "List or read the enrollments and revokes journalled under an operation id.", {
    mutates: false, json: "payload", routes: [get("/api/link/operations"), get("/api/link/operations/{id}")],
    flags: [text("--operation-id", "Read one operation."), jsonFlag("Emit {operations} or the one entry as JSON.")],
    details: ["Each entry names its reserved link and key ids, the intent and completion of every effect and its outcome: open, committed, failed_clean, residual (the Child may still hold an enrollment or a plant) or unknown. Committed and failed_clean entries stay 30 days; residual and unknown entries stay until resolved, then 30 days. Past 256 settled entries the oldest go early, never before 2 hours plus the alias-lock wait: a repeat with the same operation id and parameters (another set answers operation_mismatch) that reaches the journal within 2 hours of the answer gets the recorded outcome, except that a revoke whose own removal was interrupted resumes it first and answers that attempt (retry a transient refusal such as link_operation_in_progress), and later the id may be treated as a new operation, which enrolls a machine again if its link was removed meanwhile; at 256 open or unresolved residual or unknown entries a new journalled operation is refused (operation_journal_full) until some are resolved, and so is one after 1024 operations settled within 2 hours and three minutes, a limit of about 500 journalled operations per hour sustained. Requires loopback admin authority on the Home."] }),
  operation("link operations resolve", "--operation-id <id> --yes [--json]", "Mark a residual or unknown link operation resolved.", {
    mutates: true, json: "payload", routes: [post("/api/link/operations/{id}/resolve")],
    flags: [{ name: "--operation-id", value: "string", required: true, summary: "The residual or unknown operation." },
      { name: "--yes", value: "boolean", required: true, summary: "Confirms that the Child is clean or the loss is accepted." },
      jsonFlag("Emit the resolved entry as JSON.")],
    details: ["Changes nothing on the Child or in links.json: it records the resolution, and the entry's 30 days of retention start then. operation_not_resolvable (exit 5) for any other state, operation_not_found (exit 4). Requires loopback admin authority on the Home.",
      "A journalled revoke past its remote_cleanup intent (the Child's cleanup may have started) that then ended unknown, or that stayed open with no revoke running it (the Home stopped or the revoke failed before writing its outcome), keeps that link's tunnel down across restarts (ocx link status: reason revoke_unsettled; ocx link reconnect: link_suspended). Resolving the revoke reloads the tunnels, so the link reconnects. An open revoke cannot be resolved: repeat it with the same --operation-id and the flags of its first attempt (the journal keeps only a digest of them, so a different --purge answers operation_mismatch), then resolve it if it ends unknown."] }),
  operation("link activity clear", "--link-id <id> [--json]", "Clear one link's held activity so automatic and activity-gated Child restarts may run again.", {
    mutates: true, json: "payload", routes: [post("/api/link/children/activity/clear")],
    flags: [{ name: "--link-id", value: "string", required: true, summary: "The link whose holds to clear." }, jsonFlag("Emit {linkId, cleared} as JSON.")],
    details: ["A link Responses WebSocket that closes while Codex was busy leaves a hold, and so does a Home that stopped without a clean shutdown; a hold keeps the Child in flight so automatic and activity-gated restarts wait. ocx link status lists each held link's holds and their reasons under child.holds. Holds that only the operator can release (an unknown running turn, untracked results, no thread id, or an unknown state after a crash) end here.",
      "Clears every hold of that one link and nothing else; nothing clears holds automatically. The holds file is saved before anything is forgotten, so a failed save clears nothing (503). It does not touch live sockets or relayed requests."] }),
];
