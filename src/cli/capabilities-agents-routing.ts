import type { Capability, CapabilityFlag, CapabilityRoute } from "./capability-types";

const get = (path: string): CapabilityRoute => ({ method: "GET", path });
const post = (path: string): CapabilityRoute => ({ method: "POST", path });
const put = (path: string): CapabilityRoute => ({ method: "PUT", path });

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const numeric = (name: string, summary: string): CapabilityFlag => ({ name, value: "number", summary });
const jsonFlag = (summary = "Emit structured JSON."): CapabilityFlag => toggle("--json", summary);

const AGY_CONSENT = "Refuses agent-driven and CI runs with agent_consent_required.";

const ROSTER_LIMIT = "At most 16 models; clear sends an empty roster. agent roster is an alias.";

const FALLBACK_POLICY = "set requires models and/or --poll-ms; clear empties the models and may also set --poll-ms.";

const V2_DETAILS = [
  "Local and live targets never fall back into each other. Parse failures occur before native effects; JSON is one safe state/change/sync result, not collected log text.",
  "Local mode/keep-native and changed on/off preserve their existing sync calls even without a discovered port; threads/hints and unchanged toggles do not gain sync. Unknown or failed sync evidence is nonzero with landed state visible.",
  "Live writes use actual post-write state and full catalog outcomes; a502 can mean partial native changes. Read back before retrying; no rollback is implied.",
];

const MEMORY_DETAILS = [
  "An omitted phase keeps its existing/default route; this does not disable extraction, consolidation or the memory pipeline. File{} means no configured overrides, while clear sends null.",
  "Set replaces the full block, preserving canonical schema normalization only. No synthetic inference verifies the save. Writes report the actual normalized block and catalogRefreshPending, which is not a full catalog receipt.",
];

const COMPACTION_DETAILS = [
  "Clear restores ordinary compaction routing; it does not disable compaction. Omitted triggers/sources retain server defaults.",
  "Set replaces the full block, preserving canonical schema normalization only. No synthetic inference verifies the save. Writes report the actual normalized block and catalogRefreshPending, which is not a full catalog receipt.",
];

type Options = Pick<Capability, "mutates" | "json" | "details">
  & Partial<Pick<Capability, "routes" | "flags">>;

function action(path: string, args: string, summary: string, options: Options): Capability {
  const { mutates, json, routes = [], flags = [jsonFlag()], ...help } = options;
  const usage = `ocx ${path} ${args}`;
  return { command: path.split(" "), usage, summary, routes, flags, mutates, json, ...help };
}

export const AGENT_ROUTING_CAPABILITIES: readonly Capability[] = [
  { command: ["media", "cost"], usage: "ocx media cost --model <id> --usage <json>",
    summary: "Estimate OpenAI standard media cost locally from usage counters. Prints JSON.", routes: [], mutates: false, json: "none",
    flags: [{ name: "--model", value: "string", required: true, summary: "Exact media model ID." },
      { name: "--usage", value: "string", required: true, summary: "Usage JSON only, without prompts, credentials or media." }],
    bannerLines: ["ocx media cost             Estimate media cost from counters without sending a request"],
    details: ["Use the usage object for gpt-image-2.6-flare, gpt-image-2.6-sunburst, gpt-realtime-2.1 or gpt-realtime-2.1-mini.",
      "For gpt-live-1.2 use total durationSeconds, optional standbySeconds and optional videoSeconds during active time. Use whole seconds. Backend calls and tools are separate.",
      "Example: ocx media cost --model gpt-live-1.2 --usage '{\"durationSeconds\":60,\"videoSeconds\":30}'",
      "Rates: https://developers.openai.com/api/docs/pricing/ (standard, not batch). Missing or inconsistent breakdowns return an error."] },
  { command: ["media", "mcp"], usage: "ocx media mcp --model <id> [--model <id> ...]",
    summary: "Serve generate_image and transcribe_audio over stdio on the local proxy.", routes: [], mutates: true, json: "none",
    flags: [{ name: "--model", value: "string", required: true, summary: "Allowed image or transcription model ID. Repeat to allow additional models." }],
    bannerLines: ["ocx media mcp              Serve image and transcription tools over stdio for allowed models"],
    details: ["Generation uses the existing image route and can incur charges. Returns inline images only. No automatic retries.",
      "With supported image usage, _meta.opencodex/mediaCost reports the estimated standard OpenAI API equivalent in USD.",
      "A transcription model, such as gemini-transcribe-1, adds transcribe_audio: it reads one local audio file, sends it to the transcription route with a configured data key and returns the text."] },

  { command: ["message", "sessions"], summary: "Discover already-loaded Codex sessions locally or on an explicitly enrolled peer.", routes: [],
    flags: [jsonFlag("Emit a versioned session directory."), text("--host", "Exact enrolled peer alias or machine UUID; requires a live foreground owner.")],
    mutates: false, json: "envelope", bannerLines: ["ocx message <sub>           Codex queued messages, explicit SSH peers and foreground ownership"],
    details: ["Linux/macOS only. Local discovery uses the effective CODEX_HOME Unix socket; --host uses the live foreground owner's authenticated loopback route. Starts no daemon and returns no partial directory."] },
  { command: ["message", "send"], summary: "Submit one correlated peer message to an exact loaded Codex destination.", routes: [], mutates: true, json: "envelope",
    flags: [text("--thread", "Exact loaded UUID; choose this or --name."), text("--name", "Unique exact loaded name; choose this or --thread."),
      { name: "--stdin", value: "boolean", required: true, summary: "Read at most 16 KiB of UTF-8 message text." },
      text("--kind", "request (default), response or notification."), text("--in-reply-to", "Request message UUID; required only for a response."),
      jsonFlag("Emit a receipt with not_sent, queued or unknown status."), text("--host", "Exact enrolled peer alias or machine UUID; omit for the unchanged local path.")],
    details: ["Requires daemon support for experimental thread/queue/add. Sender context comes from CODEX_THREAD_ID, not an authentication claim.",
      "queued means submitted, not processed. unknown must not be replayed; no automatic retry, daemon start or thread resume.",
      "Exit 0: queued; 1: not sent; 3: unknown; 64: invalid usage. No Claude transport, native lifecycle mutation or skill installation."] },
  { command: ["message", "mcp"],
    usage: "ocx message mcp --codex <absolute-cli-path> --codex-home <absolute-existing-home> [--allow-reply-read] [--allow-resume --resume-socket <absolute-existing-unix-socket> --resume-permissions <profile-id>] [--allow-handoff --handoff-socket <absolute-existing-unix-socket>]",
    summary: "Serve MCP tools for stored Codex metadata, queued text, opt-in stored-turn reply reads, bounded waits, guarded existing-server resume preflight and an opt-in loaded-thread handoff.",
    routes: [], mutates: true, json: "none",
    flags: [{ name: "--codex", value: "string", required: true, summary: "Explicit local Codex CLI executable." },
      { name: "--codex-home", value: "string", required: true, summary: "Explicit existing Codex home; no creation or login." },
      toggle("--allow-reply-read", "Explicitly expose stored final-turn text through codex_read_reply and codex_wait_reply; disabled by default."),
      toggle("--allow-resume", "Expose existing-thread resume preflight; requires --resume-socket and --resume-permissions. Execution is blocked pending native atomic resume support."),
      text("--resume-socket", "Existing trusted local Unix App Server socket; requires --allow-resume, --resume-permissions and matching Codex home."),
      text("--resume-permissions", "Host-selected native profile for resume preflight; does not bypass the atomicity refusal or preserve saved permissions automatically."),
      toggle("--allow-handoff", "Expose codex_handoff_task: queue one task to an exact thread the selected existing server already has loaded in the stated workspace; requires --handoff-socket."),
      text("--handoff-socket", "Existing trusted local Unix App Server socket for codex_handoff_task; requires --allow-handoff and a matching Codex home.")],
    details: ["macOS/Linux only. Default queue/read tools need no proxy/control socket; resume uses the explicitly configured existing Unix socket. Starts bounded stdio helpers only when a tool is called; existing sessions/send behavior stays unchanged.",
      "Stored threads are not verified live sessions. queued is not processing; unknown is never replayed. --allow-reply-read exposes bounded same-turn final text, not exclusive reply ownership or goal completion. No daemon start, steer, automatic replies or registration. Resume preflight is separate opt-in through a same-home existing Unix server; managed requirements and unavailable profiles refuse. The checked native API cannot enforce unloaded-only resume atomically, so execution is blocked with resume_atomicity_unsupported; no thread/resume is sent.",
      "--allow-handoff exposes codex_handoff_task through the explicitly configured same-home Unix server. It requires an exact thread UUID and the absolute workspace that matches the thread's stored directory, refuses missing, unhealthy and other-workspace threads, returns not_resumed with no turn started for an unloaded thread, and otherwise queues once with a correlated client ID. queued is storage, not processing; no thread/resume, turn/start or fallback thread is used."] },
  { command: ["message", "claude-sessions"], usage: "ocx message claude-sessions --claude <absolute-cli-path> [--json]",
    summary: "List local Claude Code session IDs and their reported activity.", routes: [], mutates: false, json: "envelope",
    flags: [{ name: "--claude", value: "string", required: true, summary: "Absolute path to a trusted Claude Code CLI with agents --json support." },
      jsonFlag("Emit a versioned Claude Code session directory.")],
    details: ["macOS/Linux only. Invokes the selected local CLI once. Returns only UUID, interactive/background kind and busy/waiting/idle status. Does not test reachability or send a message."] },

  action("agy-task status", "[--json]", "Inspect Antigravity task delegation settings, resolved binary, and Codex MCP snippet.", {
    mutates: false, json: "payload", details: ["Opt-in and local-only; disabled by default and separate from `antigravity-acp` model routing."] }),
  action("agy-task enable", "[--workspace <abs>]... [--agy-bin <abs>] [--timeout-ms <ms>] [--max-concurrent <n>] [--mode <default|plan|accept-edits|auto>] [--json]",
    "Enable explicit Antigravity task delegation and authorize workspace roots (human terminal only).", {
    mutates: true, json: "payload",
    flags: [text("--workspace", "Absolute directory path to authorize (repeatable)."), text("--agy-bin", "Optional absolute path to `agy` or `agy.exe`."),
      numeric("--timeout-ms", "Default timeout in ms (5000-1800000)."), numeric("--max-concurrent", "Maximum concurrent tasks (1-4)."),
      text("--mode", "Maximum authorized ACP execution mode (default|plan|accept-edits|auto)."), jsonFlag()],
    details: [AGY_CONSENT] }),
  action("agy-task disable", "[--json]", "Disable explicit Antigravity task delegation (human terminal only).", {
    mutates: true, json: "payload", details: [AGY_CONSENT] }),
  action("agy-task config",
    "[--add-workspace <abs>]... [--remove-workspace <abs>]... [--agy-bin <abs|->] [--timeout-ms <ms>] [--max-concurrent <n>] [--mode <default|plan|accept-edits|auto>] [--json]",
    "Update authorized workspaces, binary path, timeout, or concurrency for Antigravity task delegation (human terminal only).", {
    mutates: true, json: "payload",
    flags: [text("--add-workspace", "Authorize an additional workspace directory."), text("--remove-workspace", "Remove an authorized workspace directory."),
      text("--agy-bin", "Set absolute `agy` binary path, or `-` to clear."), numeric("--timeout-ms", "Default timeout in ms (5000-1800000)."),
      numeric("--max-concurrent", "Maximum concurrent tasks (1-4)."), text("--mode", "Maximum authorized ACP execution mode (default|plan|accept-edits|auto)."), jsonFlag()],
    details: [AGY_CONSENT] }),
  action("agy-task run",
    "--workspace <abs> (--task <text> | --task-stdin) [--constraint <text>]... [--acceptance <text>]... [--model <id>] [--effort <level>] [--timeout-ms <ms>] [--mode <default|plan|accept-edits|auto>] [--json]",
    "Delegate one complete engineering task to the official Antigravity CLI inside an authorized workspace.", {
    mutates: true, json: "payload",
    flags: [{ name: "--workspace", value: "string", required: true, summary: "Absolute path to an authorized workspace or worktree." }, text("--task", "Task description."),
      toggle("--task-stdin", "Read task description from stdin."), text("--constraint", "Optional constraint (repeatable)."),
      text("--acceptance", "Optional acceptance criterion (repeatable)."), text("--model", "Optional supported Antigravity model identifier."),
      text("--effort", "Optional reasoning effort (minimal|low|medium|high|xhigh|max)."), numeric("--timeout-ms", "Execution timeout in ms (5000-1800000)."),
      text("--mode", "Optional narrowing execution mode (cannot exceed configured executionMode)."), jsonFlag("Emit structured task result JSON.")],
    details: ["Requires human opt-in and an authorized workspace. Launches `agy acp --sandbox` directly and never enables `--dangerously-skip-permissions`."] }),
  action("agy-task mcp", "[--agy-bin <abs>] [--allow-workspace <abs>]...", "Serve the local stdio MCP tool `delegate_antigravity_task` for Codex.", {
    mutates: true, json: "none",
    flags: [text("--agy-bin", "Optional explicit absolute path to `agy` or `agy.exe`."), text("--allow-workspace", "Optional host-authorized workspace directory (repeatable).")],
    details: ["Local stdio MCP only; inert at startup and re-reads live config on each call."] }),

  { command: ["advisor"], summary: "Inspect and configure the advisor sidecar (expert consultation for routed workers).",
    routes: [get("/api/advisor/settings"), get("/api/advisor/activity"), post("/api/advisor/consult"), put("/api/advisor/settings")],
    flags: [jsonFlag("Emit advisor settings or consultation result as JSON."), text("--question", "With consult: focused question for the advisor model."),
      text("--context", "With consult: optional background summary or failing evidence."),
      text("--worker-model", "With consult: caller model label for activity attribution."),
      text("--task-id", "With consult: stable task id required when starting a new consultation under adaptive policy; not needed for polling."),
      text("--consultation-id", "With consult: poll an in-progress consultation."), numeric("--wait-ms", "With consult: bound each long-poll round trip (0-240000 ms)."),
      text("--context-mode", "With set: context (default), full (expanded bounded caps and explicit-ID client session transcripts), or question-only."),
      text("--auto-mount-mcp", "With set: on or off (default) to auto-mount opencodex-advisor MCP for compatible active routes."),
      text("--mcp-clients", "With set: comma-separated client ids, auto (clear the explicit list; following active routes also requires --auto-mount-mcp on), or none.")],
    mutates: true, json: "payload",
    details: ["`status` (the default) reads the resolved settings; `consult` queries the advisor via `POST /api/advisor/consult` (supports `waitMs` + `202` `consultationId` polling); `mcp` serves `consult_advisor` over stdio MCP for external harnesses; `on`/`off` toggle the sidecar; `consent` records or revokes context-sharing consent; `set` updates model, effort, policy, context mode, task limit, MCP linkage, or timeout.",
      "`on` does not grant consent. Without current consent it refuses and prints the disclosure. `on --ack-context-sharing` records consent v1 and enables. `consent --revoke` removes consent: consultations not yet dispatched are blocked, but it cannot cancel a dispatched consultation or retract task context already sent.",
      "The advisor model may be any routable model string: a bare native model, an explicit `provider/model`, or an account-qualified native model.",
      "For proxy-routed workers, the Advisor skips a primary model that matches the worker literally or resolves through the router to the same provider/model, including aliases. `set --fallback-model <model>` selects a different Advisor for those requests; without one the Advisor is skipped. Combo and policy selectors remain eligible; external CLI/MCP consults keep the configured primary model.",
      "`policy: preflight` makes OpenCodex attempt one automatic consultation per task with a stable conversation identity once the task shows orientation evidence (an assistant tool call or a tool result after the latest user message). Without a stable identity, each eligible request may trigger another consultation. `policy: manual` consults only when the worker calls the synthetic `advisor` tool. Neither path sends task context without current context-sharing consent.",
      "`policy: adaptive` adds evidence-based failed-repair consultation after the same validation fails, a file edit completes, and validation fails again. Automatic calls require a stable conversation identity. `set --max-consultations <1-3>` caps adaptive task attempts, including manual calls, in a durable 24-hour budget. No semantic stuck detection is claimed.",
      "`set --context-mode question-only` sends only a fixed instruction and a required, self-contained worker question (up to 2,000 retained characters plus a truncation notice). No task history, tools, worker identity or repair evidence is attached. Automatic preflight and adaptive repair calls are paused; manual calls, consent and existing limits still apply. `set --context-mode full` expands per-message/transcript caps (128k/512k chars) and strips harness `<system-reminder>` wrappers. `set --context-mode context` restores the default context-sharing behavior.",
      "`activity` reads up to 100 recent consultation metadata records (trigger, status, models, requested and mapped effort, duration, reported tokens); no task or advice content is retained. Records are process-local and expire after 24 hours. Missing mapped effort means unreported, not successful application."] },

  { command: ["message", "enable"], summary: "Explicitly enable private remote messaging state, without starting a listener.", routes: [],
    flags: [numeric("--port", "Unprivileged IPv4-loopback port; defaults to 39176 on first enable."), jsonFlag("Emit configuration without credentials.")], mutates: true,
    json: "envelope" },
  { command: ["message", "disable"], summary: "Disable remote admission and retire the foreground owner generation.", routes: [],
    flags: [jsonFlag("Emit safe configuration.")], mutates: true, json: "envelope" },
  { command: ["message", "status"], summary: "Read enabled, running and leased/initiated route states without activation.", routes: [],
    flags: [jsonFlag("Emit safe configuration and owner observations.")], mutates: false, json: "envelope" },
  { command: ["message", "serve"], summary: "Own a foreground listener and optional duplex SSH peer routes; no automatic reconnect.", routes: [],
    flags: [text("--host", "Exact initiating peer; repeat for at most four distinct peers."), jsonFlag("Emit the startup observation without credentials.")],
    mutates: true, json: "envelope" },
  { command: ["message", "hosts", "probe"], summary: "Offer an SSH host fingerprint without enrollment or persistent changes.", routes: [],
    flags: [{ name: "--ssh", value: "string", required: true, summary: "OpenSSH destination/alias." }, jsonFlag("Emit the offered fingerprint.")], mutates: false,
    json: "envelope" },
  action("message hosts add", "<alias> --ssh <destination> --fingerprint <SHA256> [--json]",
    "Enroll outbound delivery and correlated return replies after SSH fingerprint confirmation.", {
    mutates: true, json: "envelope",
    flags: [{ name: "--ssh", value: "string", required: true, summary: "OpenSSH destination/alias." },
      { name: "--fingerprint", value: "string", required: true, summary: "Explicitly confirmed offered SSH host-key fingerprint." },
      jsonFlag("Emit enrollment metadata, never credentials.")] }),
  action("message hosts allow-inbound", "<alias-or-machine-uuid> [--json]", "Explicitly allow this enrolled peer to send any message kind to local loaded sessions.", {
    mutates: true, json: "envelope", flags: [jsonFlag("Emit the local inbound grant, without credentials.")] }),
  action("message hosts deny-inbound", "<alias-or-machine-uuid> [--json]", "Restrict this peer to correlated replies on locally opened reply routes.", {
    mutates: true, json: "envelope", flags: [jsonFlag("Emit the narrowed local inbound grant.")] }),
  { command: ["message", "hosts", "list"], summary: "List exact peer identities without credentials or listener activation.", routes: [],
    flags: [jsonFlag("Emit safe peer metadata.")], mutates: false, json: "envelope" },
  action("message hosts remove", "<alias-or-machine-uuid> [--transaction <uuid>] [--json]",
    "Revoke local admission first and report any unconfirmed remote cleanup explicitly.", {
    mutates: true, json: "envelope",
    flags: [text("--transaction", "Remove only this exact enrollment; refuse a replacement transaction."), jsonFlag("Emit local and remote revocation outcomes.")] }),
  action("message hosts abandon", "--transaction <uuid> [--json]", "Abandon an exact pending local enrollment; remote cleanup remains unconfirmed (exit 3).", {
    mutates: true, json: "envelope",
    flags: [{ name: "--transaction", value: "string", required: true, summary: "Exact pending UUID from hosts list or status; never an alias." },
      jsonFlag("Emit local abandonment and explicit remote-cleanup guidance.")] }),

  action("agent status", "[--json]", "Read agent mode, delegation, effort caps, roster, fallback and sidecars.", {
    mutates: false, json: "envelope",
    routes: [get("/api/v2"), get("/api/injection-model"), get("/api/effort-caps"), get("/api/subagent-models"), get("/api/subagent-model-fallback"), get("/api/sidecar-settings")],
    details: [] }),
  action("agent subagents", "status [--json]", "Read, replace or clear the ordered featured subagent roster.", {
    mutates: false, json: "payload", routes: [get("/api/subagent-models")], details: [ROSTER_LIMIT] }),
  action("agent subagents set", "<model,model...> [--json]", "Read, replace or clear the ordered featured subagent roster.", {
    mutates: true, json: "payload", routes: [put("/api/subagent-models")], details: [ROSTER_LIMIT] }),
  action("agent subagents clear", "[--json]", "Clear the saved subagents models.", {
    mutates: true, json: "payload", routes: [put("/api/subagent-models")], details: [ROSTER_LIMIT] }),
  action("agent fallback", "status [--json]", "Read, replace or clear fallback models and polling interval.", {
    mutates: false, json: "payload", routes: [get("/api/subagent-model-fallback")], details: [FALLBACK_POLICY] }),
  action("agent fallback set", "[model,model...] [--poll-ms <5000-600000>] [--json]", "Read, replace or clear fallback models and polling interval.", {
    mutates: true, json: "payload", routes: [put("/api/subagent-model-fallback")],
    flags: [numeric("--poll-ms", "Polling interval, 5000-600000 milliseconds."), jsonFlag()], details: [FALLBACK_POLICY] }),
  action("agent fallback clear", "[--poll-ms <5000-600000>] [--json]", "Clear the saved fallback models.", {
    mutates: true, json: "payload", routes: [put("/api/subagent-model-fallback")],
    flags: [numeric("--poll-ms", "Polling interval, 5000-600000 milliseconds."), jsonFlag()], details: [FALLBACK_POLICY] }),
  action("agent sidecar", "status [--json]", "Read configured sidecars and candidate models.", {
    mutates: false, json: "payload", routes: [get("/api/sidecar-settings")], details: [] }),
  action("agent sidecar web",
    "(--list | [--model <id|->] [--backend <openai|anthropic|xai|gemini|exa|->] [--reasoning <level>] [--enabled <on|off>] [--stream-routed-output <on|off>]) [--json]",
    "List web candidates or change the web sidecar.", {
    mutates: true, json: "payload", routes: [get("/api/sidecar-settings"), put("/api/sidecar-settings")],
    flags: [toggle("--list", "Read candidates only; cannot combine with setting flags."), text("--model", "Model selector; - clears."),
      text("--backend", "Backend selector; - clears."), text("--reasoning", "Reasoning level."), text("--enabled", "on or off."), jsonFlag(),
      text("--stream-routed-output", "Stream routed web-search model output; web only.")],
    details: ["Without --list at least one setting is required. Stored settings and Codex application outcomes remain distinct.",
      "Web reasoning remains supported even though the mutation reply does not echo it. max-descriptions and timeout belong only to vision. New-option replies project the saved web settings and actual native apply report."] }),
  action("agent sidecar vision",
    "(--list | [--model <id|->] [--backend <openai|anthropic|routed|->] [--reasoning <level>] [--max-descriptions <n>] [--enabled <on|off>] [--timeout-ms <1-2147483647>]) [--json]",
    "List vision candidates or change the vision sidecar.", {
    mutates: true, json: "payload", routes: [get("/api/sidecar-settings"), put("/api/sidecar-settings")],
    flags: [toggle("--list", "Read candidates only; cannot combine with setting flags."), text("--model", "Model selector; - clears."),
      text("--backend", "Backend selector; - clears."), text("--reasoning", "Reasoning level."), numeric("--max-descriptions", "Positive description limit."),
      text("--enabled", "on or off."), jsonFlag(), numeric("--timeout-ms", "Vision request timeout, integer1–2147483647 milliseconds.")],
    details: ["Without --list at least one setting is required. Stored settings and Codex application outcomes remain distinct.",
      "Stream-routed-output belongs only to web. Timeout changes preserve siblings; native apply and saved state are distinct."] }),

  action("fallback", "[status] [--json]", "Show which model and provider fallbacks are allowed, per-device local fallback, and the last fallback taken or refused.", {
    mutates: false, json: "payload", routes: [get("/api/fallback")], flags: [jsonFlag("Emit the ocx.fallback/1 state.")],
    details: ["Reads the live proxy. On a Remote Link Child it reads the Home's state over the link (aliases omitted). The last event is in memory and resets on restart."] }),
  action("fallback off", "[--kind model|provider|all] [--provider <name> | --route <selector> | --device <id|alias>] [--json]",
    "Refuse model or provider fallback globally or for one provider, route or device.", {
    mutates: true, json: "payload", routes: [put("/api/fallback")],
    flags: [text("--kind", "model, provider or all (default)."), text("--provider", "Scope to the provider a request started on."),
      text("--route", "Scope to an exact selector such as combo/<id> or policy/<id>."),
      text("--device", "Scope to a Remote Link id or alias, or a Hub data key id; device off always refuses."), jsonFlag("Emit the resulting state.")],
    details: ["A refused hop answers fallback_refused with the triggering failure's status. Rotation among accounts or keys of one provider pool is not a fallback and stays on."] }),
  action("fallback on", "[--kind model|provider|all] [--provider <name> | --route <selector> | --device <id|alias>] [--json]",
    "Allow model or provider fallback at one scope, overriding a broader off.", {
    mutates: true, json: "payload", routes: [put("/api/fallback")],
    flags: [text("--kind", "model, provider or all (default)."), text("--provider", "Scope to a provider."), text("--route", "Scope to an exact selector."),
      text("--device", "Scope to a device."), jsonFlag("Emit the resulting state.")],
    details: ["Route beats provider beats global. A device setting can only refuse: on for a device records the value but never reopens a hop another scope refuses."] }),
  action("fallback clear", "[--kind model|provider|all] [--provider <name> | --route <selector> | --device <id|alias>] [--json]",
    "Remove a fallback override so the scope inherits again.", {
    mutates: true, json: "payload", routes: [put("/api/fallback")],
    flags: [text("--kind", "model, provider or all (default)."), text("--provider", "Scope to a provider."), text("--route", "Scope to an exact selector."),
      text("--device", "Scope to a device."), jsonFlag("Emit the resulting state.")],
    details: ["Clearing every override restores today's behavior: every fallback allowed."] }),
  action("fallback local", "<on|off> --device <id|alias> [--json]", "Record whether a device may use its own providers while the Home is unreachable.", {
    mutates: true, json: "payload", routes: [put("/api/fallback")],
    flags: [text("--device", "Remote Link id or alias, or Hub data key id."), jsonFlag("Emit the resulting state.")],
    details: ["Run on the Home. A permission GOAT reads; OpenCodex itself keeps answering home_unreachable on the device and never serves it from local providers."] }),

  action("effort", "[status|low|medium|high|xhigh|max|ultra|-] [--json]", "Read effort settings or set the main cap with a shorthand level.", {
    mutates: true, json: "envelope", routes: [get("/api/effort-caps"), get("/api/injection-model"), put("/api/effort-caps")],
    details: ["Uses the live proxy when available, otherwise local config. Once live is selected, errors never fall back to local writes; set reads back live status and can report partial application.",
      "The shorthand ocx effort <low|medium|high|xhigh|max|ultra|-> changes only the main cap; unset aliases clear."] }),
  action("effort set", "[--main <level|->] [--subagent <level|->] [--injection <level|->] [--json]", "Set one or more effort fields.", {
    mutates: true, json: "envelope", routes: [put("/api/effort-caps"), put("/api/injection-model"), get("/api/effort-caps"), get("/api/injection-model")],
    flags: [text("--main", "Main cap; - clears."), text("--subagent", "Subagent cap; - clears."), text("--injection", "Delegation effort; - clears; also accepts none/minimal."),
      jsonFlag()],
    details: ["Local configuration is used when no live proxy is found; runtime failures are not silent offline success."] }),
  action("effort clear", "[--json]", "Clear both caps while retaining delegation effort.", {
    mutates: true, json: "envelope", routes: [put("/api/effort-caps"), get("/api/effort-caps"), get("/api/injection-model")],
    details: ["Local configuration is used when no live proxy is found; runtime failures are not silent offline success."] }),
  action("effort model", "<provider/model|model> [--json]", "Inspect a model effort ladder and wire mappings from local configuration.", {
    mutates: false, json: "envelope", details: ["Local configuration/catalog derivation; routes is empty because no management API is called."] }),

  { command: ["v2", "status"], usage: "ocx v2 [status] [--live] [--json]", summary: "Report local multi-agent mode and Codex feature settings.", routes: [get("/api/v2")],
    flags: [toggle("--live", "Use the selected runtime; otherwise preserve the local native/config operation."), jsonFlag("Emit the validated task result as one JSON document.")],
    mutates: false, json: "envelope", details: [...V2_DETAILS] },
  action("v2 on", "[--live] [--json]", "Enable the local Codex multi_agent_v2 feature.", {
    mutates: true, json: "envelope", routes: [put("/api/v2")],
    flags: [toggle("--live", "Use the selected runtime; otherwise preserve the local native/config operation."), jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...V2_DETAILS] }),
  action("v2 off", "[--live] [--json]", "Disable the local Codex multi_agent_v2 feature.", {
    mutates: true, json: "envelope", routes: [put("/api/v2")],
    flags: [toggle("--live", "Use the selected runtime; otherwise preserve the local native/config operation."), jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...V2_DETAILS] }),
  action("v2 mode", "<v1|default|v2|v2-plaintext> [--live] [--json] [--acknowledge-surface-advisory] [--acknowledge-plaintext-agent-messages]",
    "Set local model-catalog multi-agent mode.", {
    mutates: true, json: "envelope", routes: [put("/api/v2")],
    flags: [toggle("--live", "Use the selected runtime; otherwise preserve the local native/config operation."), jsonFlag("Emit the validated task result as one JSON document."),
      toggle("--acknowledge-surface-advisory", "Explicit live mode only; never implicitly acknowledged."),
      toggle("--acknowledge-plaintext-agent-messages", "Required when entering v2-plaintext; task text may remain in history, provider requests and debug state.")],
    details: [...V2_DETAILS] }),
  action("v2 model-mode", "<model> <v1|v2|v2-plaintext|default> [--live] [--json] [--acknowledge-plaintext-agent-messages]",
    "Give one catalog model its own multi-agent surface; default removes the entry.", {
    mutates: true, json: "envelope", routes: [put("/api/v2")],
    flags: [toggle("--live", "Use the selected runtime; otherwise preserve the local native/config operation."), jsonFlag("Emit the validated task result as one JSON document."),
      toggle("--acknowledge-plaintext-agent-messages", "Required when entering v2-plaintext; task text may remain in history, provider requests and debug state.")],
    details: [...V2_DETAILS] }),
  action("v2 keep-native-v1", "<on|off> [--live] [--json]", "Keep native ChatGPT on v1 while routed models use v2.", {
    mutates: true, json: "envelope", routes: [put("/api/v2")],
    flags: [toggle("--live", "Use the selected runtime; otherwise preserve the local native/config operation."), jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...V2_DETAILS] }),
  action("v2 threads", "<n> [--live] [--json]", "Set the local active-mode thread limit (integer at least 1).", {
    mutates: true, json: "envelope", routes: [put("/api/v2")],
    flags: [toggle("--live", "Use the selected runtime; otherwise preserve the local native/config operation."), jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...V2_DETAILS] }),
  action("v2 mode-hint", "<text|--clear> [--live] [--json]; ocx v2 mode-hint [--live] [--json] -- <literal-text>",
    "Set nonblank local delegation hint text or restore effort-derived policy.", {
    mutates: true, json: "envelope", routes: [put("/api/v2")],
    flags: [toggle("--clear", "Unset the hint."), toggle("--live", "Use the selected runtime; otherwise preserve the local native/config operation."),
      jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...V2_DETAILS,
      "Use -- before one literal hint that equals a reserved control such as --live, --json or --clear. Text after the terminator is never interpreted as a target/output flag."] }),

  action("combo list", "[--json]", "List saved combos.", { mutates: false, json: "payload", routes: [get("/api/combos")], details: [] }),
  action("combo show", "<id> [--json]", "Read one saved combo from the collection.", {
    mutates: false, json: "payload", routes: [get("/api/combos")], details: [] }),
  action("combo set",
    "<id> [--targets <provider/model[:weight],...> | --targets-file <FILE|->] [--strategy <failover|round-robin|random|least-used|reset-window|jev>] [--sticky <1-100|->] [--cooldown-reprobe <on|off>] [--cooldown-reprobe-interval <ms>] [--effort <low|medium|high|xhigh|max|ultra|->] [--effort-mode <fallback|force|->] [--alias <name|->] [--native-alias [on|off]] [--allow-metered-targets <on|off>] [--quota-only-fallback <on|off>] [--preserve-fallback-model <on|off>] [--display-name <label|->] [--description <text|->] [--decision-provider <provider|-> | --decision-model <route|->] [--decision-timeout <ms|->] [--decision-quota-signals <on|off|->] [--decision-quota-tiers <JSON|->] [--jev-subscription-fallback <on|off|->] [--jev-quota-pacing <on|off|->] [--session-pin <duration|->] [--session-pin-effort <pinned|per-turn>] [--rename-from <id>] [--image-input <auto|disabled>] [--reasoning-effort-mode <strict|adaptive>] [--context-window-policy <min|max|->] [--jev-effort-mode <decide|client>] [--json]",
    "Create, update or rename a combo.", {
    mutates: true, json: "payload", routes: [get("/api/combos"), put("/api/combos")],
    flags: [text("--quota-only-fallback", "on limits ordered fallback to confirmed quota or billing exhaustion."),
      text("--preserve-fallback-model", "on holds the resolved model ID across ordered fallback hops."),
      text("--allow-metered-targets", "on grants operator consent to metered targets only on a loopback-only proxy; off clears it."),
      text("--targets", "Ordered provider/model[:weight] list; required for creation."), text("--strategy", "Routing strategy."),
      text("--sticky", "Round-robin limit 1-100; - resets."), text("--cooldown-reprobe", "Opt into one recovery pass when all eligible targets cool; off by default."),
      text("--cooldown-reprobe-interval", "Minimum interval between recovery passes in ms (1000..86400000); default 300000."), text("--effort", "Default effort; - clears."),
      text("--effort-mode", "fallback or force; - resets to fallback."), text("--alias", "Alias; - clears."), text("--display-name", "Label; - clears."),
      text("--description", "Catalog row description; - clears."), text("--decision-provider", "JEV provider; - clears."),
      text("--decision-model", "JEV route; - clears; exclusive with provider."), text("--decision-timeout", "JEV deadline 1000-120000 ms; - clears."),
      text("--decision-quota-signals", "JEV advisory quota on/off; - clears."), text("--decision-quota-tiers", "Partial JSON thresholds; - clears."),
      text("--jev-subscription-fallback", "JEV only: on offers paid API targets only after matching subscription exhaustion is confirmed; - clears."),
      text("--jev-quota-pacing", "JEV only: on chooses the fastest permitted speed forecast to last through each reset; - clears."),
      text("--session-pin", "JEV session pin idle window 1m-24h (90s, 20m, 1h); - clears."),
      text("--session-pin-effort", "pinned reuses the pinned effort; per-turn asks JEV for the pinned target's effort each turn."),
      text("--rename-from", "Existing combo ID to rename."), jsonFlag(),
      text("--native-alias", "Bare legacy flag means on; explicit on/off preserves presence, including false."),
      text("--targets-file", "Bounded ordered target JSON array, exclusive with --targets; preserves effort/profile/last-resort metadata."),
      text("--image-input", "auto or disabled; explicit auto clears the previous disabled choice."),
      text("--reasoning-effort-mode", "strict or adaptive, distinct from --effort-mode fallback/force."),
      text("--context-window-policy", "Catalog context window policy for union combos: min (default), max, or - to clear."),
      text("--jev-effort-mode", "JEV wire-effort owner: decide (default) applies the decision effort; client keeps its target and leaves effort to combo policy.")],
    details: ["create and update are aliases of set. Existing fields are read before writing; --targets replaces targets. Without --strategy an existing combo keeps its stored strategy and JEV policy; a new combo defaults to failover.",
      "force overrides valid client effort and may increase cost and latency.",
      "Only the implemented target grammar is supported; full GUI target metadata and routing-profile writes are separate tasks.",
      "New file/flag conflicts refuse before transport. Partial edits preserve target metadata; explicit false/default values override server carry. Turning a native alias off may also require clearing its incompatible alias.",
      "Read/merge/write uses one target and remains an upsert without revision CAS. Saved-but-incomplete catalog outcomes return nonzero with their receipt."] }),
  action("combo remove", "<id> --yes [--json]", "Remove a saved combo after explicit confirmation.", {
    mutates: true, json: "payload", routes: [{ method: "DELETE", path: "/api/combos" }],
    flags: [{ name: "--yes", value: "boolean", summary: "Confirm deletion.", required: true }, jsonFlag()],
    details: ["delete is an alias; the ID is encoded in the id query parameter."] }),

  action("route policy list", "[--json]", "List saved routing profiles and revisions.", {
    mutates: false, json: "payload", routes: [get("/api/routing-profiles")], details: [] }),
  action("route policy show", "<id> [--json]", "Read one saved routing profile.", {
    mutates: false, json: "payload", routes: [get("/api/routing-profiles")], details: [] }),
  action("route policy dry-run", "<id> [--model-context <tokens>] [--tools] [--image] [--structured-output] [--json]",
    "Evaluate a saved profile against explicit requirements without changing it.", {
    mutates: true, json: "payload", routes: [post("/api/routing-profiles/dry-run")],
    flags: [numeric("--model-context", "Positive context window requirement."), toggle("--tools", "Require tools."), toggle("--image", "Require image input."),
      toggle("--structured-output", "Require structured output."), jsonFlag()],
    details: ["evaluate and dry-run do not save the profile, but their POST can activate Lab and start automation already enabled by local policy. No profile create, update or delete is exposed."] }),
  action("route policy evaluate", "<id> [--model-context <tokens>] [--tools] [--image] [--structured-output] [--json]",
    "Evaluate a saved profile against explicit requirements without changing it.", {
    mutates: true, json: "payload", routes: [post("/api/routing-profiles/dry-run")],
    flags: [numeric("--model-context", "Positive context window requirement."), toggle("--tools", "Require tools."), toggle("--image", "Require image input."),
      toggle("--structured-output", "Require structured output."), jsonFlag()],
    details: ["evaluate and dry-run do not save the profile, but their POST can activate Lab and start automation already enabled by local policy. No profile create, update or delete is exposed."] }),
  action("route policy create", "<id> --file <FILE|-> [--json]", "Create a routing profile from an editable-only document.", {
    mutates: true, json: "envelope", routes: [put("/api/routing-profiles")],
    flags: [{ name: "--file", value: "string", summary: "Bounded editable profile JSON; omit show DTO id/model/revision fields.", required: true },
      jsonFlag("Emit the validated command result as JSON.")],
    details: ["The server validates provider/alias/routing relationships and may activate Lab plus automation already enabled on the target. No implicit decision/inference probe follows the save.",
      "An existing ID refuses rather than becoming an update.",
      "Unknown/readonly/nested unsupported file fields refuse; no raw validator issues or file contents are echoed."] }),
  action("route policy update", "<id> --file <FILE|-> --expected-revision <revision> [--json]", "Update a routing profile from an editable-only document.", {
    mutates: true, json: "envelope", routes: [put("/api/routing-profiles")],
    flags: [{ name: "--file", value: "string", summary: "Bounded editable profile JSON; omit show DTO id/model/revision fields.", required: true },
      { name: "--expected-revision", value: "string", summary: "Exact nonblank revision observed by the caller; never automatically refreshed.", required: true },
      jsonFlag("Emit the validated command result as JSON.")],
    details: ["The server validates provider/alias/routing relationships and may activate Lab plus automation already enabled on the target. No implicit decision/inference probe follows the save.",
      "Stale revision is exit5 with no overwrite/retry; missing profile is exit4.",
      "Unknown/readonly/nested unsupported file fields refuse; no raw validator issues or file contents are echoed."] }),
  action("route policy remove", "<id> --yes [--json]", "Remove one exact routing profile ID.", {
    mutates: true, json: "envelope", routes: [{ method: "DELETE", path: "/api/routing-profiles" }],
    flags: [{ name: "--yes", value: "boolean", summary: "Explicitly confirm removal.", required: true }, jsonFlag("Emit the validated command result as JSON.")],
    details: ["Uses the internal stored ID, not a public model alias. DELETE has no revision guard. Saved/catalog outcomes remain distinct; no alternate-target retry."] }),

  action("combo stats", "<id> [--range <7d|30d|all>] [--json]", "Read JEV decision and token coverage for an exact combo ID.", {
    mutates: false, json: "envelope", routes: [get("/api/usage")],
    flags: [text("--range", "7d,30d or all; default30d."), jsonFlag("Emit the validated command result as JSON.")],
    details: ["Uses jev=1,comboId and range. Preserves actual counts, nullable averages, measurement coverage and incomplete/truncated history.",
      "No monetary cost or comparative savings baseline exists in this DTO. This is not a decision probe and makes no model inference request."] }),

  action("agent memory-models show", "[--json]", "Read the memory model override block.", {
    mutates: false, json: "envelope", routes: [get("/api/settings")], flags: [jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...MEMORY_DETAILS] }),
  action("agent memory-models set",
    "(--file <FILE|-> | [--extract-model <model> [--extract-effort <effort>]] [--consolidation-model <model> [--consolidation-effort <effort>]]) [--json]",
    "Replace the memory model override block.", {
    mutates: true, json: "envelope", routes: [put("/api/settings")],
    flags: [text("--file", "Bounded strict block JSON or explicit stdin; exclusive with all scalar fields."), text("--extract-model", "Extraction override model."),
      text("--extract-effort", "Requires an extraction model."), text("--consolidation-model", "Consolidation override model."),
      text("--consolidation-effort", "Requires a consolidation model."), jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...MEMORY_DETAILS] }),
  action("agent memory-models clear", "[--json]", "Clear the memory model override block.", {
    mutates: true, json: "envelope", routes: [put("/api/settings")], flags: [jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...MEMORY_DETAILS] }),
  action("agent compaction-routing show", "[--json]", "Read the compaction routing override block.", {
    mutates: false, json: "envelope", routes: [get("/api/settings")], flags: [jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...COMPACTION_DETAILS] }),
  action("agent compaction-routing set", "(--file <FILE|-> | --model <model> [--effort <effort>] [--triggers <manual,auto>] [--sources <selector,...>]) [--json]",
    "Replace the compaction routing override block.", {
    mutates: true, json: "envelope", routes: [put("/api/settings")],
    flags: [text("--file", "Bounded strict block JSON or explicit stdin; exclusive with all scalar fields."), text("--model", "Required routing override model in scalar mode."),
      text("--effort", "Optional canonical pinned effort."), text("--triggers", "Unique nonempty manual/auto values; no lossy filtering."),
      text("--sources", "Unique exact selectors or provider/* patterns; omitted means all/default scope."), jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...COMPACTION_DETAILS] }),
  action("agent compaction-routing clear", "[--json]", "Clear the compaction routing override block.", {
    mutates: true, json: "envelope", routes: [put("/api/settings")], flags: [jsonFlag("Emit the validated task result as one JSON document.")],
    details: [...COMPACTION_DETAILS] }),
];
