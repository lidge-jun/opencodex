import type { Capability, CapabilityFlag, CapabilityRoute } from "./capability-types";

const get = (path: string): CapabilityRoute => ({ method: "GET", path });
const post = (path: string): CapabilityRoute => ({ method: "POST", path });
const put = (path: string): CapabilityRoute => ({ method: "PUT", path });

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const numeric = (name: string, summary: string): CapabilityFlag => ({ name, value: "number", summary });
const jsonFlag = (summary = "Emit the result as JSON."): CapabilityFlag => toggle("--json", summary);

const LIVE_READ = "Reads the running proxy management API.";

const CODEX_LOG_CHANGES = "Also accepted after observe storage codex-logs. Mutates logs or their protection immediately; this handler has no --yes option.";

const SERVICE_DETAILS = [
  "Local OS service manager: macOS launchd, Linux systemd, Windows Task Scheduler or WinSW. No management API or JSON mode.",
  "Backend options apply only to install; other verbs use the installed backend.",
];

const CLAUDE_SHIM = "Linux and macOS only. Native Claude and shell startup files are not modified.";

const TRAY_DETAILS = [
  "Local Windows-only tray lifecycle; no management API. Status on other platforms reports unsupported.",
  "Lifecycle writes require Windows.",
];

const CONFIG_SCOPE = "Local config/file operation; no management API request or automatic live convergence.";

function logFilters(): CapabilityFlag[] {
  return [
    text("--surface", "all | codex | claude | grok."),
    text("--model", "Case-insensitive exact identity across requested, resolved, served and attempted models."),
    text("--provider", "Case-insensitive provider or failover attempt identity."),
    text("--status", "all | success (200-299) | errors (400-599)."),
    text("--time-window", "all | 15m | 1h | 24h, relative to observation time."),
    numeric("--min-tok-per-sec", "Inclusive minimum observed token speed."),
    numeric("--max-tok-per-sec", "Exclusive maximum observed token speed."),
    toggle("--intercepted-only", "Rows carrying an observed rewrite marker."),
    text("--protocol-mode", "all | native | translated | legacy-bridge | blocked | none."),
    text("--conversation", "Conversation ID or stored hash."),
    text("--classifier-stage", "all selects both marked stages; stage1 or stage2 selects one. Omit for all traffic."),
    numeric("--scan-limit", "1-2000 raw rows inspected; default 2000."),
    numeric("--limit", "1-2000 matching rows returned; default 200."),
    jsonFlag("Versioned view with filters, cursor and observed-window counts."),
    toggle("--jsonl", "Matching rows only; exclusive with --json."),
  ];
}

type Options = Pick<Capability, "mutates" | "json" | "details">
  & Partial<Pick<Capability, "routes" | "flags">>;

function command(path: string, args: string, summary: string, options: Options): Capability {
  const { mutates, json, routes = [], flags = [jsonFlag()], ...help } = options;
  const usage = args ? `ocx ${path} ${args}` : `ocx ${path}`;
  return { command: path.split(" "), summary, usage, routes, flags, mutates, json, ...help };
}

function logFilter(path: "logs filter" | "observe logs filter"): Capability {
  return command(path,
    "[--surface <all|codex|claude|grok>] [--model <id>] [--provider <name>] [--status <all|success|errors>] [--time-window <all|15m|1h|24h>] [--min-tok-per-sec <n>] [--max-tok-per-sec <n>] [--intercepted-only] [--protocol-mode <all|native|translated|legacy-bridge|blocked|none>] [--conversation <id>] [--classifier-stage <all|stage1|stage2>] [--scan-limit <1-2000>] [--limit <1-2000>] [--json|--jsonl]",
    "Select a bounded log snapshot with dashboard filters.", {
    mutates: false, json: "envelope", routes: [get("/api/logs")], flags: logFilters(),
    details: ["One snapshot: filters run locally over the raw server window before the output limit. No follow/events; existing logs behavior remains available.",
      "JSON schemaVersion1 reports scanLimit, loaded, matched, returned and limit for this observed window only. Cursor is not a resumable filter token.",
      "Empty matches succeed; malformed, refused, oversized or unavailable responses fail. SIGINT130/SIGTERM143 preserve cancellation."] });
}

function debugCommands(target: string, resetHelp: string): Capability[] {
  const path = `debug ${target}`;
  const actions = ["status", "on", "off", "reset"].map(action => {
    const status = action === "status";
    const summary = status ? `Read ${target} debug state.` : `Set ${target} debug override ${action}.`;
    return command(`${path} ${action}`, "", summary, {
      mutates: !status, json: "none", routes: [status ? get("/api/debug") : put("/api/debug")], flags: [],
      details: ["Requires a running proxy; legacy text output only."],
    });
  });
  return [
    command(path, "[status|on|off|reset]", `Read or change the ${target} debug override.`, {
      mutates: true, json: "none", routes: [get("/api/debug"), put("/api/debug")], flags: [],
      details: ["Mixed family: omitted action/status reads; on/off/reset change runtime overrides. No JSON mode.", resetHelp],
    }),
    ...actions,
  ];
}

/** Verified existing handlers only; local operations never claim management routes. */
export const OBSERVE_SYSTEM_CAPABILITIES: readonly Capability[] = [
  { command: ["stop"], usage: "ocx stop [--json]", summary: "Stop the proxy; preserve connected-client integrations, restore native Codex config for standalone owners.",
    routes: [get("/api/stop"), post("/api/stop")], flags: [jsonFlag("Emit one structured stop summary; human output moves to stderr.")], mutates: true, json: "envelope",
    details: ["Connected clients verify runtime preservation support before stopping; unavailable or unsupported live targets refuse without stopping the service. Proven-stopped clients remain successful when the manager is inactive.",
      "Siblings and connected clients preserve shared integrations. Standalone owners restore native Codex configuration and remove the managed Grok block.",
      "JSON uses ocx-stop/1 and retains the same exit codes: 0, 1, 79 (history cleanup incomplete), 80 (teardown deferred)."] },

  logFilter("logs filter"),
  logFilter("observe logs filter"),

  command("companion usage", "[--json]", "Read today and 30-day totals using saved companion filters.", {
    mutates: false, json: "envelope", routes: [get("/api/companion/settings"), get("/api/usage")],
    flags: [jsonFlag("Versioned filtered ranges, settings provenance and partial status.")],
    details: ["Reads saved settings then two usage ranges on the same runtime; this is not an atomic snapshot. No connected-client management relay or local fallback.",
      "Preserves null/default/corrupt settings provenance, missing measurements and incomplete reports. Filters follow saved model and hidden-provider preferences.",
      "Any unavailable range yields partial:true and exit1 while preserving the other result. Both available yields exit0 even when incomplete. SIGINT130/SIGTERM143 emit no late report."] }),

  command("observe logs",
    "[--provider <name>] [--model <id>] [--status <code>] [--conversation <id>] [--account <label>] [--classifier-stage <all|stage1|stage2>] [--limit <n>] [--follow] [--json|--jsonl]; ocx observe logs --follow --events [--limit <1-2000>]",
    "Read or follow request logs.", {
    mutates: false, json: "payload", routes: [get("/api/logs")],
    flags: [text("--provider", "Filter provider, including failover attempts."), text("--model", "Filter model, including failover attempts."),
      text("--status", "Filter status code."), text("--conversation", "Filter conversation ID."), text("--account", "Filter stable account log label."),
      text("--classifier-stage", "all selects both marked stages; stage1 or stage2 selects one. Omit for all traffic."),
      numeric("--limit", "Positive row limit; default 200."), toggle("--follow", "Poll once per second; use --jsonl for streaming."), toggle("-f", "Alias of --follow."),
      jsonFlag(), toggle("--jsonl", "Emit one row per JSON line; exclusive with --json."),
      toggle("--events", "Versioned snapshot/append JSONL; requires --follow, conflicts with --json. Redundant --jsonl is accepted.")],
    details: ["Follow uses the server cursor and a bounded ordered window, preserving same-ID amendments and repeated row occurrences. It never enables logging.",
      "--events emits version1 snapshots/appends with cursor and limit for observed-window reconstruction. Legacy row JSONL cannot express removals or resets exactly; neither mode promises lossless history between polls.",
      "Follow limit is1–2000, default200. Polling is serial and cancellable; SIGINT exits130 and SIGTERM143. Malformed/oversized/unavailable responses stop without a fabricated empty snapshot or retry."] }),

  command("logs history",
    "[--provider <name>] [--model <id>] [--requested-model <id>] [--status <code>] [--conversation <id>] [--surface <name>] [--protocol <responses|chat|messages>] [--api-key-id <id>] [--profile <id>] [--fallback <true|false>] [--classifier-stage <all|stage1|stage2>] [--from <epoch-ms|ISO-datetime>] [--to <epoch-ms|ISO-datetime>] [--cursor <token>] [--limit <1-100>] [--json|--jsonl]",
    "Page the indexed request-history ledger with filters and a resumable cursor.", {
    mutates: false, json: "payload", routes: [get("/api/request-history")],
    flags: [text("--provider", "Filter provider, including failover attempts."), text("--model", "Filter served model, including failover attempts."),
      text("--requested-model", "Filter the model the client asked for."), numeric("--status", "HTTP status 100-599."),
      text("--conversation", "Conversation ID or stored hash."), text("--surface", "Calling client surface recorded on the row."),
      text("--protocol", "Inbound wire: responses, chat or messages."), text("--api-key-id", "Exact management key id recorded on the row."),
      text("--profile", "Routing profile id."), text("--fallback", "true selects rows that failed over; false selects rows that did not."),
      text("--classifier-stage", "all selects both marked stages; stage1 or stage2 selects one. Omit for all traffic."),
      text("--from", "Inclusive start as epoch milliseconds or ISO datetime with timezone."),
      text("--to", "Inclusive end as epoch milliseconds or ISO datetime with timezone."), text("--cursor", "Opaque nextCursor from a previous page."),
      numeric("--limit", "1-100 rows; default 50."), jsonFlag("Emit the management payload, including hasMore, nextCursor and index."),
      toggle("--jsonl", "Matching rows only; hasMore and nextCursor go to stderr.")],
    details: ["Pages the derived request-history index, not the recent /api/logs ring. Empty matches succeed. Also accepted after observe logs.",
      "JSON is the management payload. JSONL emits entries only; resume with --cursor from stderr when hasMore is true."] }),
  command("logs get", "<request-id> [--json]", "Read one canonical request-history row by request ID.", {
    mutates: false, json: "payload", routes: [get("/api/request-history/{id}")], flags: [jsonFlag("Emit the canonical row as JSON.")],
    details: ["The request ID is URI-encoded. This is the stored row, not the route-decision view from logs explain. A missing id is a 404. Also accepted after observe logs."] }),
  command("logs explain", "<request-id> [--json]", "Explain the recorded routing decision for one request.", {
    mutates: false, json: "payload", routes: [get("/api/request-history/{id}/route-decision")],
    details: ["The request ID is URI-encoded; this reads an existing decision and sends no model request.", "Also accepted after observe logs."] }),
  command("logs rebuild-index", "[--json]", "Rebuild the local request-history index.", {
    mutates: true, json: "payload",
    details: ["Local derived SQLite index rebuild from the canonical ledger; no management API request.", "Also accepted after observe logs."] }),
  command("logs index-status", "[--json]", "Read and refresh local request-history index metadata.", {
    mutates: true, json: "payload",
    details: ["Local index open may create, ingest or rebuild the derived SQLite index; this is not a write-free file inspection.", "Also accepted after observe logs."] }),

  command("observe usage",
    "[--range <today|1d|7d|30d|all>] [--surface <all|codex|claude|grok>] [--since <epoch-ms|ISO-datetime>] [--until <epoch-ms|ISO-datetime>] [--provider <name>] [--model <id>] [--api-key-id <id>] [--classifier-stage <all|stage1|stage2>] [--search <text>] [--top <1-1000>] [--json]",
    "Read token and estimated-cost usage.", {
    mutates: false, json: "payload", routes: [get("/api/usage")],
    flags: [text("--range", "today | 1d | 7d | 30d | all; default 30d."), text("--surface", "all | codex | claude | grok; default all."),
      text("--since", "Inclusive epoch milliseconds or ISO datetime with timezone; requires --until."),
      text("--until", "Inclusive end; requires --since. Custom bounds override --range."), text("--provider", "Filter provider."), text("--model", "Filter model."),
      jsonFlag(), text("--api-key-id", "Exact nonblank management key scope; connected clients refuse this before reading their enrolled key."),
      numeric("--top", "1-1000 human model rows; default 10, or 100 with --search. Applied after search; ignored with --json. Totals unchanged."),
      text("--classifier-stage", "all selects both marked stages; stage1 or stage2 selects one. Omit for all traffic. Connected clients must run on the hub or omit this filter."),
      text("--search", "Model-row substring view over model/provider/resolvedModel; default top100 by tokens. Whole-report totals stay unchanged.")],
    details: ["Also available as ocx usage. Connected clients read only their enrolled-key Hub report through /v1/usage; caller --api-key-id is refused before key read/transport and never grants management authority.",
      "Nonclient --api-key-id uses /api/usage and requires matching filter acknowledgment. An unknown acknowledged key is empty/matched:false, not404. Custom-window acknowledgment remains required.",
      "--search filters only returned model rows after scope acknowledgment. Blank search selects the top100 model rows by default; modelView reports match/return counts without recomputing totals."] }),

  command("usage compare", "[--range <today|1d|7d|30d>] [--surface <all|codex|claude|grok>] [--provider <name>] [--model <id>] [--api-key-id <id>] [--json]",
    "Compare a usage range with the previous equal window.", {
    mutates: false, json: "envelope", routes: [get("/api/usage")],
    flags: [text("--range", "today | 1d | 7d | 30d; default 30d. all is refused."), text("--surface", "all | codex | claude | grok; default all."),
      text("--provider", "Filter provider."), text("--model", "Filter model."), text("--api-key-id", "Exact nonblank management key scope; connected clients refuse this."),
      jsonFlag("Emit current, previous, delta and change percentages.")],
    details: ["Two sequential GET /api/usage reads: the named range at now, then the same range shifted back one equal window. Custom since/until must be acknowledged on both. --range all is refused.",
      "Also accepted after observe usage. Default range is 30d. This is not an atomic snapshot."] }),

  command("observe storage", "[--limit <n>] [--json]", "Read storage diagnostics.", {
    mutates: false, json: "payload", routes: [get("/api/storage")],
    flags: [numeric("--limit", "Positive limit forwarded to the endpoint; endpoint semantics apply."), jsonFlag()], details: [LIVE_READ] }),
  command("observe memory", "[--limit <n>] [--json]", "Read memory diagnostics.", {
    mutates: false, json: "payload", routes: [get("/api/system/memory")],
    flags: [numeric("--limit", "Positive limit forwarded to the endpoint; endpoint semantics apply."), jsonFlag()], details: [LIVE_READ] }),
  command("observe debug", "[--limit <n>] [--json]", "Read debug diagnostics.", {
    mutates: false, json: "payload", routes: [get("/api/debug")],
    flags: [numeric("--limit", "Positive limit forwarded to the endpoint; endpoint semantics apply."), jsonFlag()], details: [LIVE_READ] }),
  command("observe claude-inbound", "[--limit <n>] [--json]", "Read claude-inbound diagnostics.", {
    mutates: false, json: "payload", routes: [get("/api/claude/inbound-debug")],
    flags: [numeric("--limit", "Positive limit forwarded to the endpoint; endpoint semantics apply."), jsonFlag()],
    details: ["Snapshot read; no follow or cursor option."] }),
  command("observe injection", "[--limit <n>] [--json]; ocx observe injection --follow [--limit <1-2000>] [--jsonl]",
    "Read or follow the existing injection diagnostic buffer.", {
    mutates: false, json: "payload", routes: [get("/api/debug/injection-logs")],
    flags: [numeric("--limit", "Follow1–2000, default500; one-shot retains its existing positive endpoint limit."),
      toggle("--follow", "Follow increasing observed sequence values without enabling capture."), toggle("--jsonl", "Follow only: emit one diagnostic row per line."),
      jsonFlag("Emit the command result as JSON.")],
    details: ["--json stays one-shot; --jsonl requires --follow. Empty polls stay silent and do not prove capture is disabled.",
      "The API has no epoch or gap marker. Detected runtime changes stop with restart-follow guidance; undetected restarts and burst/ring loss cannot be excluded. No settings writes or automatic reconnect.",
      "SIGINT130/SIGTERM143 cancel request/body/wait and release invocation resources."] }),

  command("memory", "[--limit <n>] [--json]", "Read runtime memory and active-turn diagnostics.", {
    mutates: false, json: "payload", routes: [get("/api/system/memory")], flags: [numeric("--limit", "Positive limit forwarded to the endpoint."), jsonFlag()],
    details: ["Alias of observe memory."] }),

  command("storage codex-logs status", "[--json]", "Inspect Codex Log Guard state.", {
    mutates: false, json: "payload", routes: [get("/api/storage/codex-logs")],
    details: ["Also accepted after observe storage codex-logs. Omitted action defaults to status."] }),
  command("storage codex-logs protect", "[--mode <compat|quiet>] [--json]", "Protect Codex logs in compat or quiet mode.", {
    mutates: true, json: "payload", routes: [post("/api/storage/codex-logs/protect")], flags: [text("--mode", "compat | quiet; default compat."), jsonFlag()],
    details: [CODEX_LOG_CHANGES] }),
  command("storage codex-logs unprotect", "[--json]", "Remove Codex log protection.", {
    mutates: true, json: "payload", routes: [post("/api/storage/codex-logs/unprotect")], details: [CODEX_LOG_CHANGES] }),
  command("storage codex-logs repair", "[--json]", "Repair Codex log protection.", {
    mutates: true, json: "payload", routes: [post("/api/storage/codex-logs/repair")], details: [CODEX_LOG_CHANGES] }),
  command("storage codex-logs compact", "[--json]", "Compact Codex logs.", {
    mutates: true, json: "payload", routes: [post("/api/storage/codex-logs/compact")], details: [CODEX_LOG_CHANGES] }),
  command("storage trash list", "[--json]", "Read quarantine batches.", {
    mutates: false, json: "payload", routes: [get("/api/storage/trash")], details: [] }),
  command("storage policy show", "[--json]", "Read cleanup policy and job state.", {
    mutates: false, json: "payload", routes: [get("/api/storage/cleanup-policy")], details: [] }),
  command("storage trash restore", "<entry-id> --yes [--json]", "Restore one quarantined session batch.", {
    mutates: true, json: "payload", routes: [post("/api/storage/trash/restore")],
    flags: [{ name: "--yes", value: "boolean", summary: "Required confirmation before restoring stored sessions.", required: true }, jsonFlag()],
    details: ["Moves files and reconciles database rows; partial outcomes remain in the response."] }),
  command("storage policy set",
    "[--enabled <true|false>] [--archived-bytes-over <bytes>] [--reduce-to-bytes <bytes> | --remove-oldest-percent <1-100> | --percent <1-100>] [--mode <quarantine|permanent>] [--schedule <startup|daily|weekly|manual>] [--json]",
    "Save submitted cleanup policy fields.", {
    mutates: true, json: "payload", routes: [put("/api/storage/cleanup-policy")],
    flags: [text("--enabled", "true | false."), numeric("--percent", "Oldest archived-session percentage; server validates the 1-100 policy range."),
      text("--mode", "quarantine | permanent."), text("--schedule", "startup | daily | weekly | manual."), jsonFlag(),
      numeric("--archived-bytes-over", "Nonnegative safe integer byte trigger; zero is valid."),
      numeric("--reduce-to-bytes", "Nonnegative safe integer cleanup target, exclusive with either percentage spelling."),
      numeric("--remove-oldest-percent", "Canonical integer percentage spelling; mutually exclusive with --percent and byte target.")],
    details: ["Only supplied fields are written. Omitted enabled/mode/schedule remain unchanged; setting a policy does not run cleanup or implicitly enable it.",
      "Both percentage spellings use integer CLI grammar and server range validation. The alias cannot be combined with the canonical percentage flag."] }),
  command("storage policy run", "--yes [--json]", "Run the stored cleanup policy immediately.", {
    mutates: true, json: "payload", routes: [post("/api/storage/cleanup-policy/run")],
    flags: [{ name: "--yes", value: "boolean", summary: "Required confirmation for immediate archived-session cleanup.", required: true }, jsonFlag()],
    details: ["Run acceptance is not completion; inspect storage policy show for job state."] }),
  ...debugCommands("provider", "Reset follows the environment default. Logs have a separate child command."),
  command("debug provider logs", "[-f|--follow]", "Read or follow provider debug log lines.", {
    mutates: false, json: "none", routes: [get("/api/debug/logs")], flags: [toggle("-f", "Follow new sequence numbers."), toggle("--follow", "Alias of -f.")],
    details: ["Text lines only; initial limit 500, then sequence-based polling."] }),
  ...debugCommands("usage", "Reset follows the environment default. Logs have a separate child command."),
  command("debug usage logs", "[-f|--follow]", "Read or follow usage debug log lines.", {
    mutates: false, json: "none", routes: [get("/api/debug/usage-logs")], flags: [toggle("-f", "Follow new sequence numbers."), toggle("--follow", "Alias of -f.")],
    details: ["Text lines only; initial limit 500, then sequence-based polling."] }),
  ...debugCommands("injection", "Reset follows the environment default. Buffered reads use observe injection."),
  ...debugCommands("claude", "Reset follows the environment default. Buffered reads use observe claude-inbound."),

  command("system status", "[--json]", "Read settings, startup health and memory together.", {
    mutates: false, json: "envelope", routes: [get("/api/settings"), get("/api/startup-health"), get("/api/system/memory")],
    details: ["Default system action. The CLI bundles three payloads; this does not call /api/system/health."] }),
  command("system settings",
    "[--auto-start <on|off>] [--stream-mode <auto|legacy-tee|eager-relay>] [--desktop-authless <on|off>] [--client-compaction <on|off>] [--show-codex-credits <on|off>] [--account-picker <on|off>] [--main-account-hard-lock <on|off>] [--main-account-hard-lock-short <80-100>] [--main-account-hard-lock-long <80-100>] [--main-account-hard-lock-unlock <short|long|both>] [--main-account-hard-lock-resume <short|long|both>] [--ultra-fast-tier <on|off>] [--ultra-fast-accounts <all|none|id[,id...]>] [--fast-rows <on|off>] [--reserve <on|off>] [--replay-refusal-retryable <on|off>] [--auto-speed <on|off>] [--auto-speed-default <inherit|auto>] [--auto-speed-reserve <0-99>] [--main-account-hard-lock-fallback <on|off|clear>] [--main-account-hard-lock-fallback-model <model>] [--main-account-hard-lock-fallback-effort <effort|->] [--compaction-instructions <text|->] [--compaction-recovery <on|off|clear>] [--compaction-recovery-model <model>] [--compaction-recovery-devin-invalid-argument <on|off>] [--expected-revision <revision>] [--reasoning-retention <on|off|clear>] [--reasoning-retention-max-percent <percent|->] [--reasoning-retention-max-tokens <tokens|->] [--json]",
    "Read or update supported runtime settings.", {
    mutates: true, json: "envelope", routes: [get("/api/settings"), put("/api/settings")],
    flags: [text("--auto-start", "on | off for Codex autostart."), text("--stream-mode", "auto | legacy-tee | eager-relay."),
      text("--desktop-authless", "on | off for Codex Desktop authless."),
      text("--client-compaction", "on | off for native replay portability; summaries may consume provider quota."), jsonFlag(),
      text("--show-codex-credits", "on/off display preference only; never paid-credit permission."), text("--account-picker", "on/off Codex account picker visibility."),
      text("--main-account-hard-lock", "on/off routing ownership policy; does not rotate native login."),
      text("--main-account-hard-lock-short", "Short-window threshold, integer 80–100."), text("--main-account-hard-lock-long", "Long-window threshold, integer 80–100."),
      text("--main-account-hard-lock-unlock", "Temporarily unlock short, long, or both windows; send alone."),
      text("--main-account-hard-lock-resume", "Resume protection for short, long, or both windows; send alone."),
      text("--ultra-fast-tier", "on/off routing tier; confirmed by same-target read-back."),
      text("--ultra-fast-accounts", "all, none, or comma-separated account IDs; confirmed by read-back."),
      text("--fast-rows", "on/off Fast model rows, separate from provider Fast."),
      text("--reserve", "on/off Luna Reserve compatibility; independent of desktop authless, grants no entitlement."),
      text("--replay-refusal-retryable", "on/off: answer a refused replay with a retryable 502; a retry can repeat inference and billing."),
      text("--auto-speed", "on/off for Auto speed on native OpenAI models."), text("--auto-speed-default", "inherit or auto: the speed used when a request names none."),
      text("--auto-speed-reserve", "Quota percentage that Auto speed keeps, integer 0–99."),
      text("--main-account-hard-lock-fallback", "on/off pauses or resumes the reroute and keeps its model; clear removes the block."),
      text("--main-account-hard-lock-fallback-model", "Model that takes qualifying requests while the main-account lock blocks."),
      text("--main-account-hard-lock-fallback-effort", "Reasoning effort for the fallback model; - clears."),
      text("--compaction-instructions", "Text added to proxy-generated compaction summaries, at most 8192 characters; - clears."),
      text("--compaction-recovery", "on/off keeps the model; clear removes the block."), text("--compaction-recovery-model", "Model tried after a compaction fails."),
      text("--compaction-recovery-devin-invalid-argument", "on/off: also recover from Devin invalid-argument failures."),
      text("--expected-revision", "compactionRecoveryRevision from an earlier read; the write is refused with exit 5 if recovery changed since. Omitted: the revision read by this command is sent."),
      text("--reasoning-retention", "on/off keeps the limits; clear removes the block."),
      text("--reasoning-retention-max-percent", "Share of the context window kept, above 0 and at most 100; - clears."),
      text("--reasoning-retention-max-tokens", "Token limit, positive integer; - clears.")],
    details: ["Mixed read/write: no setting flags reads; setting flags write only submitted fields. Stored, effective and config-apply states can differ.",
      "New-option writes use narrow fields and actual observed values. Ultra Fast tier and account selection are read back; missing/mismatching evidence stays saved-but-unverified and nonzero.",
      "catalogRefreshPending is not a full catalog disposition. Native apply can remain deferred/refused separately. Old no-new-option settings output remains compatible.",
      "Fallback, recovery and retention edits read the stored block and change only the named parts. Recovery writes always carry a revision, so a concurrent recovery save is refused with exit 5 and nothing is written; read again before retrying. The other blocks have no revision, so the last save wins."] }),
  command("system startup health", "[--json]", "Read startup protection.", {
    mutates: false, json: "payload", routes: [get("/api/startup-health")], details: ["health is the default; status is its alias."] }),
  command("system startup install-service", "[--json]", "Request startup install-service.", {
    mutates: true, json: "payload", routes: [post("/api/startup-action")],
    details: ["The server invokes the platform-local service repair or shim installation and reports its outcome."] }),
  command("system startup install-shim", "[--json]", "Request startup install-shim.", {
    mutates: true, json: "payload", routes: [post("/api/startup-action")],
    details: ["The server invokes the platform-local service repair or shim installation and reports its outcome."] }),
  command("system diagnostics", "[--json]", "Read project-config diagnostics.", {
    mutates: false, json: "payload", routes: [get("/api/diagnostics/project-config")],
    details: ["Runs against the serving proxy; inspect the returned saved/applied or failure result."] }),
  command("system diagnostics windows-replace-retries", "[--json]", "Read how often the running proxy repeated a Windows file replace.", {
    mutates: false, json: "payload", routes: [get("/api/system/windows-replace-retries")],
    flags: [jsonFlag("Emit the counters, keyed by writer and error code, as JSON.")],
    details: ["Counters start at zero with each proxy start and only a proxy on Windows adds to them. retried counts repeated attempts; exhausted counts replaces that failed after every retry."] }),
  command("engine report", "[--json]", "Emit a redacted diagnostic report of engine, state, lease, service and exit-code health.", {
    mutates: false, json: "envelope",
    flags: [jsonFlag("Emit the redacted ocx.engine.report/1 JSON document.")],
    details: ["Read-only local inspection; works offline without starting or mutating the proxy or shims.",
      "Redacts secrets, tokens, API keys, sensitive headers and raw user home paths before printing."] }),
  command("system sync", "[--json]", "Synchronize client catalogs and configuration.", {
    mutates: true, json: "payload", routes: [post("/api/sync")], details: ["Runs against the serving proxy; inspect the returned saved/applied or failure result."] }),
  command("system update check", "[--channel <latest|preview>] [--json]", "Check the package update channel.", {
    mutates: false, json: "payload", routes: [get("/api/update/check")], flags: [text("--channel", "latest | preview; default latest."), jsonFlag()],
    details: ["Checks registry availability; does not install."] }),
  command("system update run", "[--channel <latest|preview>] [--restart <on|off>] --yes [--json]", "Start a package update job.", {
    mutates: true, json: "payload", routes: [post("/api/update/run")],
    flags: [text("--channel", "latest | preview; default latest."), text("--restart", "on | off; default on."),
      { name: "--yes", value: "boolean", summary: "Required confirmation for package update.", required: true }, jsonFlag()],
    details: ["Installs software and may restart the proxy. Acceptance is not completion; inspect system update status with the returned job ID."] }),
  command("system update status", "<job-id> [--json]", "Read one package update job.", {
    mutates: false, json: "payload", routes: [get("/api/update/status")], details: [] }),

  command("config show", "[--json] [--source]", "Local configuration show.", {
    mutates: false, json: "envelope", flags: [toggle("--source", "Include source diagnostics."), jsonFlag()],
    details: [CONFIG_SCOPE, "Displayed credential values are masked.", "Always emits JSON; --source wraps config with source/error/warnings. Default action when omitted."] }),
  command("config get", "<dot.path> [--json]", "Local configuration get.", {
    mutates: false, json: "payload", details: [CONFIG_SCOPE, "Displayed credential values are masked."] }),
  command("config set", "<dot.path> <json-or-string> [--json]", "Local configuration set.", {
    mutates: true, json: "envelope", details: [CONFIG_SCOPE, "Displayed credential values are masked."] }),
  command("config unset", "<dot.path> [--json]", "Local configuration unset.", { mutates: true, json: "envelope", details: [CONFIG_SCOPE] }),
  command("config validate", "[path|-] [--json]", "Local configuration validate.", { mutates: false, json: "envelope", details: [CONFIG_SCOPE] }),
  { command: ["config", "export"], summary: "Raw configuration export with an optional JSON file receipt.", routes: [],
    flags: [jsonFlag("Emit a JSON receipt for a file destination; stdout export stays raw.")], mutates: true, json: "payload",
    details: [CONFIG_SCOPE,
      "Human-only secret-bearing export: raw credentials are included. Keep the file and stdout out of agent transcripts. --json emits {ok:true,path} for a file destination; export to - always emits the raw config."] },
  command("config import", "<path|-> --yes [--json]", "Local configuration import.", {
    mutates: true, json: "envelope",
    flags: [{ name: "--yes", value: "boolean", summary: "Required confirmation before replacing local config.", required: true }, jsonFlag()],
    details: [CONFIG_SCOPE, "Replaces local configuration after schema validation; requires --yes. Restart or explicitly sync if needed.",
      "A saved engine name is restored even if this version cannot run it. With --json, engineSelection reports that preference and its blockers."] }),

  command("companion show", "[--json]", "Read companion settings, defaults and presence.", {
    mutates: false, json: "payload", routes: [get("/api/companion/settings")], details: ["Settings only; no usage timeline request."] }),
  command("companion set", "<key>=<value> [...] [--json]", "Save selected companion settings.", {
    mutates: true, json: "payload", routes: [put("/api/companion/settings")], details: ["Values are parsed as JSON when valid, otherwise as strings."] }),
  command("companion reset", "[--json]", "Restore companion defaults.", {
    mutates: true, json: "payload", routes: [put("/api/companion/settings")], details: ["Settings only; no usage timeline request."] }),

  command("service install", "[--native|--scheduler] [--allow-uac]", "Install the local background service.", {
    mutates: true, json: "none",
    flags: [toggle("--native", "Windows WinSW backend; exclusive with --scheduler."), toggle("--scheduler", "Scheduled backend; exclusive with --native."),
      toggle("--allow-uac", "Allow Windows to prompt for elevation during a fresh Task Scheduler install or its cleanup. Requires explicit install and is incompatible with --native.")],
    details: [...SERVICE_DETAILS] }),
  command("service repair", "", "Repair local service registration and verify serving health.", {
    mutates: true, json: "none", flags: [], details: [...SERVICE_DETAILS] }),
  command("service restart", "", "Restart the local background service.", { mutates: true, json: "none", flags: [], details: [...SERVICE_DETAILS] }),
  command("service start", "", "Start the registered local service.", { mutates: true, json: "none", flags: [], details: [...SERVICE_DETAILS] }),
  command("service stop", "", "Stop the registered local service.", { mutates: true, json: "none", flags: [], details: [...SERVICE_DETAILS] }),
  command("service status", "[--json]", "Inspect local service-manager status.", {
    mutates: false, json: "payload", flags: [jsonFlag("Emit the passive service status document as JSON.")],
    details: ["Local OS service manager: macOS launchd, Linux systemd, Windows Task Scheduler or WinSW. No management API.",
      "--json is passive: schemaVersion 1 with installed, running, enabled, viable, stale, conflict, backend (launchd|systemd|schtasks|winsw|none), label, serving {probed, ok, port}, summary, logPath, ownershipLease and desktopLogin. It starts, stops, installs and repairs nothing.",
      "Backend options apply only to install; other verbs use the installed backend."] }),
  command("service uninstall", "", "Uninstall the local service.", {
    mutates: true, json: "none", flags: [],
    details: ["Local OS service manager: macOS launchd, Linux systemd, Windows Task Scheduler or WinSW. No management API or JSON mode.", "remove is an alias for uninstall."] }),

  command("claude-shim install", "", "Install the private Claude Code PATH overlay.", {
    mutates: true, json: "none", flags: [], details: [CLAUDE_SHIM] }),
  command("claude-shim status", "", "Inspect Claude Code overlay installation and PATH activation.", {
    mutates: false, json: "none", flags: [], details: [CLAUDE_SHIM] }),
  command("claude-shim uninstall", "", "Remove only the managed Claude Code overlay.", {
    mutates: true, json: "none", flags: [], details: [CLAUDE_SHIM] }),

  command("codex-shim install", "", "Local Codex launcher shim install.", {
    mutates: true, json: "none", flags: [],
    details: ["Local launcher/PATH wrapper operation on macOS, Linux and Windows; no management API or JSON mode.",
      "On macOS/Linux, installs the private PATH overlay and explicitly migrates legacy in-place shims; automatic repair does not migrate them.",
      "On macOS/Linux with sh/bash/zsh, source the printed codex-shell-env.sh path, then add that line after PATH setup in your shell startup file.",
      "Installation diagnoses wrapper health and reports readiness warnings; Windows keeps in-place wrappers."] }),
  command("codex-shim status", "", "Local Codex launcher shim status.", {
    mutates: false, json: "none", flags: [],
    details: ["Local launcher/PATH wrapper operation on macOS, Linux and Windows; no management API or JSON mode.",
      "Reports wrapper health, Unix overlay PATH activation, and explicit legacy migration guidance.",
      "For JSON, run ocx status --json and inspect codexShim; this command rejects --json and unexpected arguments."] }),
  command("codex-shim uninstall", "", "Local Codex launcher shim uninstall.", {
    mutates: true, json: "none", flags: [],
    details: ["Local launcher/PATH wrapper operation on macOS, Linux and Windows; no management API or JSON mode.", "remove aliases uninstall."] }),

  command("tray install", "[--no-start] [--json]", "Windows tray install.", {
    mutates: true, json: "envelope", flags: [toggle("--no-start", "Install without starting the tray."), jsonFlag()], details: [...TRAY_DETAILS] }),
  command("tray start", "[--json]", "Windows tray start.", { mutates: true, json: "envelope", details: [...TRAY_DETAILS] }),
  command("tray stop", "[--json]", "Windows tray stop.", { mutates: true, json: "envelope", details: [...TRAY_DETAILS] }),
  command("tray status", "[--json]", "Windows tray status.", { mutates: false, json: "envelope", details: [...TRAY_DETAILS] }),
  command("tray uninstall", "[--json]", "Windows tray uninstall.", {
    mutates: true, json: "envelope",
    details: ["Local Windows-only tray lifecycle; no management API. Status on other platforms reports unsupported.", "remove aliases uninstall."] }),

  { command: ["system", "health"], usage: "ocx system health [--json]", summary: "Read authenticated service health and spend-ledger diagnostics.",
    routes: [get("/api/system/health")], flags: [jsonFlag("Emit the command result as JSON.")], mutates: false, json: "payload",
    details: ["Distinct from root health liveness and system status aggregation. An ok endpoint can have a degraded ledger; this is an observation, not an all-subsystems health certificate."] },

  { command: ["companion", "timeline"],
    usage: "ocx companion timeline [--hours <6|24|72|168>] [--bucket-minutes <1-1440>] [--metric <total|input|output|cached>] [--aggregation <sum|average|max>] [--grouping <model|modelAccount>] [--model <provider/model> ...] [--hide-provider <name> ...] [--json]",
    summary: "Read usage timeline buckets with explicit completeness and filter metadata.", routes: [get("/api/usage/timeline")],
    flags: [numeric("--hours", "6,24,72 or168; default24."), numeric("--bucket-minutes", "1–1440 and at most2000 buckets; default60."),
      text("--metric", "total,input,output orcached; defaulttotal."), text("--aggregation", "sum,average ormax; defaultsum."),
      text("--grouping", "model ormodelAccount; defaultmodel."), text("--model", "Repeat exact provider/model IDs; encoded as the existing models list, up to100."),
      text("--hide-provider", "Repeat providers to exclude; this is not positive provider inclusion."), jsonFlag("Emit the command result as JSON.")],
    mutates: false, json: "payload",
    details: ["start/end are epoch seconds. The end must match the request-time bucket or its immediate successor after an observed rollover; stale windows are refused. Empty series still includes metadata; missingMeasurements and truncated remain visible instead of implying measured complete zero traffic.",
      "Uses existing query validation and checks applied model/provider-exclusion scope. It does not change companion settings or request inference."] },

  { command: ["safety", "status"], usage: "ocx safety status [--json]", summary: "Show the feature kill switches and what turned each feature off.",
    routes: [get("/api/feature-safety")], flags: [jsonFlag("Emit the switches as JSON.")], mutates: false, json: "payload",
    details: ["Reads the running proxy, whose OCX_DISABLE_FEATURES can differ from this shell's, and falls back to feature-safety.json and this shell when none answers. source says which.",
      "restartRequired is true when the running proxy still uses the earlier setting."] },
  { command: ["safety", "disable"], usage: "ocx safety disable <feature>... [--json]", summary: "Turn features off in feature-safety.json.", routes: [],
    flags: [jsonFlag("Emit the result and the switches as JSON.")], mutates: true, json: "envelope",
    details: ["Features: parked-mcp, acp-pool, wasm-core, codex-app-server, claude-cli-sdk, grok-acp, link-ws, client-writers.",
      "Edits the file directly, so it works while the proxy is stopped and with a damaged config.json. A running turn finishes on the path it started with. wasm-core needs a restart.",
      "Turning a provider off never moves its turns to another provider. client-writers stops new writes only: disconnect, restore and uninstall still work."] },
  { command: ["safety", "enable"], usage: "ocx safety enable <feature>... [--json]", summary: "Turn features on again in feature-safety.json.", routes: [],
    flags: [jsonFlag("Emit the result and the switches as JSON.")], mutates: true, json: "envelope",
    details: ["A feature named in the proxy's OCX_DISABLE_FEATURES stays off until the variable changes and the proxy restarts."] },

  { command: ["telemetry", "status"], usage: "ocx telemetry status [--json]", summary: "Inspect anonymous telemetry consent status and the daily payload preview.",
    routes: [get("/api/telemetry")], flags: [jsonFlag("Emit the telemetry status and preview as JSON.")], mutates: false, json: "payload",
    details: ["Reads live status from the running proxy and falls back to local configuration and ledger preview when the proxy is stopped.",
      "Previews the oldest eligible unsent day, or the latest completed day with previewEligible = false when no day is eligible. Never creates or transmits a telemetry install identifier."] },
  { command: ["telemetry", "enable"], usage: "ocx telemetry enable [--json]", summary: "Opt in to anonymous daily usage telemetry.", routes: [],
    flags: [jsonFlag("Emit the updated telemetry status as JSON.")], mutates: true, json: "envelope",
    details: ["Requires an interactive human terminal, prints the telemetry disclosure block, and asks for confirmation before recording telemetry.decision = accepted.",
      "Refuses with agent_consent_required when agent-driven and with tty_required when non-interactive or running under OCX_SERVICE."] },
  { command: ["telemetry", "disable"], usage: "ocx telemetry disable [--json]",
    summary: "Opt out of anonymous daily usage telemetry and delete the local telemetry identifier.", routes: [],
    flags: [jsonFlag("Emit the updated telemetry status as JSON.")], mutates: true, json: "envelope",
    details: ["Writes telemetry.decision = declined in local config.json and removes telemetry-id.json.", "Always permitted, including in agent-driven sessions."] },
  { command: ["telemetry", "profile", "status"], usage: "ocx telemetry profile status [--json]",
    summary: "Inspect the opt-in public leaderboard profile, its next submission preview and its ranks.",
    routes: [get("/api/telemetry/profile"), get("/api/telemetry/profile/rank")], flags: [jsonFlag("Emit the profile status, preview and ranks as JSON.")], mutates: false,
    json: "payload",
    details: ["Reads live status from the running proxy and falls back to the local profile file when the proxy is stopped.", "Never prints the profile secret."] },
  { command: ["telemetry", "profile", "connect"], usage: "ocx telemetry profile connect --handle <handle> [--name <display name>] [--avatar <colour>] [--json]",
    summary: "Create an opt-in public leaderboard profile.", routes: [],
    flags: [text("--handle", "Public handle: 3 to 24 lowercase letters, digits or hyphens."), text("--name", "Public display name; defaults to the handle."),
      text("--avatar", "Avatar colour from the fixed palette; default blue."), jsonFlag("Emit the connected profile as JSON.")],
    mutates: true, json: "envelope",
    details: ["Requires an interactive human terminal and anonymous telemetry turned on, prints the public-profile disclosure, and asks for confirmation (default no).",
      "Refuses with agent_consent_required when agent-driven and with tty_required when non-interactive or running under OCX_SERVICE."] },
  { command: ["telemetry", "profile", "disconnect"], usage: "ocx telemetry profile disconnect [--json]",
    summary: "Delete the public leaderboard profile and all its data on the server.", routes: [{ method: "DELETE", path: "/api/telemetry/profile" }],
    flags: [jsonFlag("Emit the disconnect outcome as JSON.")], mutates: true, json: "envelope",
    details: ["Always permitted, including in agent-driven sessions and while anonymous telemetry is off.",
      "Uses the running proxy when available and otherwise deletes directly; an unreachable telemetry service leaves the deletion pending for the proxy to retry."] },
];
