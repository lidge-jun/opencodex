import type { Capability, CapabilityFlag, CapabilityRoute } from "./capability-types";

const get = (path: string): CapabilityRoute => ({ method: "GET", path });
const post = (path: string): CapabilityRoute => ({ method: "POST", path });
const put = (path: string): CapabilityRoute => ({ method: "PUT", path });
const patch = (path: string): CapabilityRoute => ({ method: "PATCH", path });
const remove = (path: string): CapabilityRoute => ({ method: "DELETE", path });

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const numeric = (name: string, summary: string): CapabilityFlag => ({ name, value: "number", summary });
const jsonFlag = (summary = "Emit the operation receipt as JSON."): CapabilityFlag => toggle("--json", summary);

type Options = Pick<Capability, "mutates" | "json" | "details">
  & Partial<Pick<Capability, "routes" | "flags">>;

function operation(path: string, args: string, summary: string, options: Options): Capability {
  const { mutates, json, routes = [], flags = [], ...help } = options;
  const usage = `ocx ${path} ${args}`;
  return { command: path.split(" "), summary, usage, routes, mutates, json, flags, ...help };
}

/** Existing provider/model handlers; local configuration operations deliberately have no routes. */
export const PROVIDER_MODEL_CAPABILITIES: readonly Capability[] = [
  { command: ["batch", "submit"], summary: "Submit independent text requests to the official OpenAI Batch API (opt-in; refuses agent-driven runs).",
    usage: "ocx batch submit --model MODEL --prompt TEXT [--file FILE ...] [--dry-run [--output FILE]] [--json]", routes: [],
    flags: [text("--model", "Native Batch-capable OpenAI model."), text("--prompt", "Shared instruction."), text("--file", "Explicit UTF-8 file; repeat for independent items."),
      toggle("--dry-run", "Preview without credentials or upload."), text("--output", "With --dry-run, save the exact JSONL to a new private file."),
      jsonFlag("Print machine-readable results.")],
    mutates: true, json: "envelope", bannerLines: ["ocx batch <sub>             Review, submit and retrieve asynchronous OpenAI Batch jobs"] },
  operation("batch review", "--input FILE --project PROJECT [--json]", "Review an existing text-only Responses Batch JSONL file offline.", {
    mutates: false, json: "envelope",
    flags: [{ name: "--input", value: "string", required: true, summary: "UTF-8 Responses Batch JSONL file." },
      { name: "--project", value: "string", required: true, summary: "OpenAI API project ID to bind to the review." },
      jsonFlag("Print the review receipt as JSON for approval.")],
    details: ["The receipt records the SHA-256 of the exact bytes, item IDs, model, project, endpoint and completion window. Save it for approval.",
      "Review needs no configuration, credential or network access."] }),
  operation("batch approve", "--input FILE --receipt RECEIPT --project PROJECT [--dry-run] [--json]",
    "Approve reviewed text requests for the specified OpenAI API project in an operator terminal.", {
    mutates: true, json: "envelope",
    flags: [{ name: "--input", value: "string", required: true, summary: "The exact JSONL file used for review." },
      { name: "--receipt", value: "string", required: true, summary: "JSON receipt saved from batch review." },
      { name: "--project", value: "string", required: true, summary: "OpenAI API project ID recorded in the receipt." },
      toggle("--dry-run", "Check the input and review receipt offline."), jsonFlag("Print machine-readable results.")],
    details: ["Paid approval uses the active official OpenAI API key in the operator's local OpenCodex configuration. Standard input and standard error must be attached to a non-agent terminal. The confirmation defaults to No, and --json can redirect standard output.",
      "The CLI rechecks both files after confirmation, pins upload and creation to the project, and makes one create attempt. Reconcile an unconfirmed create in the same project before considering a new submission."] }),
  { command: ["batch", "list"], summary: "Find OpenCodex batches in the same API project.", usage: "ocx batch list [--project PROJECT] [--after BATCH_ID] [--json]",
    routes: [],
    flags: [text("--project", "Pin the read to this OpenAI API project."), text("--after", "Cursor from the previous page."), jsonFlag("Print machine-readable results.")],
    mutates: false, json: "envelope" },
  { command: ["batch", "status"], summary: "Read job state and request counts.", usage: "ocx batch status BATCH_ID [--project PROJECT] [--json]", routes: [],
    flags: [text("--project", "Pin the read to this OpenAI API project."), jsonFlag("Print machine-readable results.")], mutates: false, json: "envelope" },
  { command: ["batch", "results"], summary: "Read output and errors by input ID.", usage: "ocx batch results BATCH_ID [--project PROJECT] [--json]", routes: [],
    flags: [text("--project", "Pin the read to this OpenAI API project."), jsonFlag("Print machine-readable results.")], mutates: false, json: "envelope" },

  operation("provider add",
    "<name> [--adapter <id>] [--base-url <url>] [--responses-path <path>] [--auth-mode <key|forward|oauth|local>] [--api-key <key>] [--api-key-transport <x-api-key|bearer>] [--default-model <id>] [--model <id> --text-only] [--google-tool-schema-policy <compatible|reject-lossy>] [--github-copilot-host <hostname>] [--allow-private-network] [--set-default] [--force] [--sync | --live] [--json]",
    "Add a provider locally or explicitly to the running proxy.", {
    mutates: true, json: "envelope", routes: [get("/api/providers"), get("/api/provider-presets"), post("/api/providers")],
    flags: [text("--adapter", "Required for a provider absent from the registry."), text("--base-url", "Upstream URL; required for an unregistered provider."),
      text("--api-key", "Legacy argv credential input; prefer the human-operated stdin account add-key workflow."), text("--api-key-transport", "x-api-key or bearer."),
      text("--default-model", "Default upstream model ID."), text("--model", "Model for --text-only; requires that flag."),
      toggle("--text-only", "Declare text-only input for --model or the default model."), text("--google-tool-schema-policy", "Google adapter: compatible or reject-lossy."),
      text("--github-copilot-host", "github-copilot only: github.com or a <tenant>.ghe.com host."), toggle("--allow-private-network", "Permit a private upstream network."),
      toggle("--set-default", "Also select this provider as default."), toggle("--force", "Replace an existing provider."),
      toggle("--sync", "Local only: perform requested Codex sync, including in JSON mode; saved-but-unsynced failures remain nonzero."), jsonFlag(),
      toggle("--live", "Use the selected running proxy; omission retains local configuration behavior."),
      text("--responses-path", "Relative upstream Responses path; no scheme, query or fragment."), text("--auth-mode", "Explicit key, forward, oauth or local auth mode.")],
    details: ["Without --live, saves local configuration; --sync reports its actual disposition and needsSync, never fabricated client application. --live cannot be combined with --sync.",
      "Live add reads the target roster and presets. An observed existing row requires --force; POST remains upsert, so the preflight is not atomic create-only protection.",
      "Canonical OpenAI uses the target preset unchanged; transport/auth/model overrides are refused in live add. No local registry fallback when a needed target preset is missing.",
      "Keep real credentials out of argv and agent transcripts; this does not authorize credential capture."] }),
  operation("provider show", "<name> [--json]", "Inspect one locally configured provider.", {
    mutates: false, json: "envelope", flags: [jsonFlag("Emit the local provider view.")],
    details: ["Reads local config; masks API-key and key-pool fields. This is not a live provider read or a general secret-export interface."] }),
  operation("provider remove", "<name> [--json]; ocx provider remove <name> --live --yes [--json]", "Remove a local provider or explicitly delete it from the running proxy.", {
    mutates: true, json: "envelope", routes: [remove("/api/providers")],
    flags: [toggle("--live", "Use the selected running proxy; omission retains local configuration behavior."),
      toggle("--yes", "Required with --live for provider and dependent custom-model/account cleanup."), jsonFlag()],
    details: ["Local removal preserves its existing refusal for the current default and has no --yes option.",
      "Live removal uses one server DELETE. The server can choose a replacement default and clean custom models, context caps and OAuth accounts; dependency/last-provider refusals stay authoritative.",
      "No local fallback, multi-step deletion or automatic retry. A saved result with failed catalog convergence exits nonzero without claiming rollback."] }),
  operation("provider set-default", "<name> [--live] [--json]", "Select the default provider locally or explicitly on the running proxy.", {
    mutates: true, json: "envelope", routes: [patch("/api/providers")],
    flags: [toggle("--live", "Use the selected running proxy; omission retains local configuration behavior."), jsonFlag()],
    details: ["Omission of --live retains local save/no-op semantics. Live sends only setDefault:true; disabled/unknown providers are refused by the server. This operation does not claim client synchronization."] }),
  operation("provider edit",
    "<name> [--adapter <id>] [--base-url <url>] [--default-model <id|->] [--auth-mode <key|forward|oauth|local|->] [--note <text|->] [--api-key-transport <x-api-key|bearer|->] [--headers <json|->] [--enabled <on|off>] [--live-models <on|off>] [--retain-models <id,id|->] [--model <id> --text-only] [--xai-chat <on|off>] [--allow-private-network <on|off>] [--model-context-tier <model=default|long_context>] [--github-copilot-host <hostname|->] [--upstream-http-version <http1.1|->] [--fast <on|off>] [--context-window <tokens|->] [--project <id|->] [--location <region|->] [--preserve-responses-reasoning <on|off|->] [--transient-retry <json|->] [--daybreak-model <id|->] [--model-context-window <model=tokens|model=-|->] [--openrouter-routing <json|->] [--model-openrouter-routing <model=json|model=-|->] [--auto-review-model <selector|->] [--auto-review-override <model=selector|model=-|->] [--restrict-to-local-interactive <on|off|->] [--quota-polling <on|off|->] [--account-pool-strategy <sticky-cache|round-robin|least-used|pinned|->] [--json]; ocx provider edit <name> --api-key-stdin [--json]",
    "Patch an existing provider through the running proxy.", {
    mutates: true, json: "payload", routes: [patch("/api/providers"), get("/api/providers/keys"), post("/api/providers/keys"), remove("/api/providers/keys")],
    flags: [text("--adapter", "Adapter ID."), text("--base-url", "Upstream URL."), text("--default-model", "Model ID; - clears."),
      text("--auth-mode", "key, forward, oauth, local; - clears."), text("--note", "Note; - clears."), text("--api-key-transport", "x-api-key or bearer; - clears."),
      text("--headers", "JSON object; - or JSON null clears."), text("--enabled", "on or off."), text("--live-models", "on or off."),
      text("--retain-models", "Comma-separated IDs; - clears with null."), text("--model", "Requires --text-only."),
      toggle("--text-only", "Requires --model; declare text-only input."), text("--xai-chat", "xai only: on uses Chat, off opts into Responses."),
      text("--allow-private-network", "on or off."), text("--model-context-tier", "Repeatable github-copilot model=default or model=long_context."),
      text("--github-copilot-host", "github-copilot only: github.com or a <tenant>.ghe.com host; - clears."), jsonFlag("Emit the management receipt."),
      text("--upstream-http-version", "http1.1 pins HTTP/1.1; - clears the override."), text("--fast", "on or off; false is an explicit edit."),
      text("--context-window", "Positive safe integer provider context limit; - clears, zero is invalid."), text("--project", "Google Cloud project ID; - clears."),
      text("--location", "Google Cloud location; - clears."),
      toggle("--api-key-stdin", "Replace the active API key with one read from piped stdin. Cannot be combined with other edits, and never takes the key as an argument."),
      text("--preserve-responses-reasoning", "on or off: replay plaintext reasoning to a custom Responses endpoint; - clears."),
      text("--transient-retry", "JSON policy with enabled, attempts, holdMaxMs or overloadBackoff. Replaces the whole policy; - clears."),
      text("--daybreak-model", "openai only: concrete GPT model ID for Daybreak; - returns to Automatic."),
      text("--model-context-window", "Repeatable model=tokens. model=- removes one model; - clears all."),
      text("--openrouter-routing", "JSON object with order, only or allowFallbacks. Replaces the provider rule; - clears."),
      text("--model-openrouter-routing", "Repeatable model=<json>. model=- removes one model; - clears all."),
      text("--auto-review-model", "Provider-wide reviewer selector; - clears. Not available for openai."),
      text("--auto-review-override", "Repeatable model=selector. model=- removes one model; - clears all. Not available for openai."),
      text("--restrict-to-local-interactive", "Antigravity CLI (ACP) only: on or off; - clears."),
      text("--quota-polling", "Antigravity CLI (ACP) only: on or off; - clears."),
      text("--account-pool-strategy", "Antigravity CLI (ACP) only: sticky-cache, round-robin, least-used or pinned; - clears.")],
    details: ["At least one edit is required; only supplied fields are patched. update is an existing alias. Use provider show only for local state, not as proof of the live write.",
      "Management errors use safe fixed provider diagnostics; catalog failures retain the saved receipt and a nonzero exit.",
      "A field value the CLI or the target refuses exits 2 and saves nothing.",
      "--api-key-stdin uses the key pool endpoints. It activates the new key, confirms that, then removes the key that was active before; other pool keys stay. If a step after storing the key does not finish, it exits 1 and the JSON result has success:false with a problem code. It refuses environment and keychain references; use account add-key for those."] }),
  operation("provider test", "<name> [--model <id> [--yes]] [--json]", "Probe discovery connectivity or explicitly test one model completion.", {
    mutates: true, json: "payload", routes: [post("/api/providers/test"), post("/api/providers/test-completion")],
    flags: [text("--model", "Run one bounded completion for this model instead of discovery."),
      toggle("--yes", "Confirm completion quota/cost; requires --model. Mandatory with --json or non-interactive input."),
      jsonFlag("Emit the probe result; completion warnings go to stderr.")],
    details: ["Without --model, discovery behavior is unchanged; static catalogs can return applicable:false. Completion tests print a quota/cost warning and require a default-No terminal confirmation or --yes; cancellation exits 1 without a request.",
      "Completion output includes TTFT, total latency, upstream/wire model metadata and comparison. Metadata is not proof of model identity; mismatch still exits 0. Failed tests exit 1; non-applicable results exit 0."] }),
  operation("provider quota", "[--refresh] [--json]", "Read provider quota reports, optionally refreshing them.", {
    mutates: false, json: "payload", routes: [get("/api/provider-quotas")],
    flags: [toggle("--refresh", "Request refresh=1; may contact providers and update cached observations."), jsonFlag("Emit the quota report.")],
    details: ["Reads quota observations without changing operator settings. Cache misses may probe upstream even without --refresh; --refresh bypasses the cache and updates observations. This GET is not the POST account-refresh operation.",
      "With an openai-apikey key, openaiPrepaidBalance reports the OpenAI API prepaid balance: status available with remaining USD and updatedAt, or status unavailable with a reason and no amount. billingUrl opens OpenAI Billing. Never read unavailable as zero."] }),
  operation("provider daybreak-models", "[--json]", "List concrete models confirmed for Daybreak Blue by eligible Codex login accounts.", {
    mutates: false, json: "payload", routes: [get("/api/providers/daybreak-models")], flags: [jsonFlag("Emit the confirmed model IDs as JSON.")] }),
  operation("provider presets", "[--json]", "Read provider presets from the running proxy.", {
    mutates: false, json: "payload", routes: [get("/api/provider-presets")], flags: [jsonFlag("Emit the preset payload.")] }),
  operation("provider account-mode", "<pool|direct> [--json]", "Set OpenAI Codex account routing to pool or direct.", {
    mutates: true, json: "payload", routes: [patch("/api/providers")], flags: [jsonFlag("Emit the management receipt.")],
    details: ["Patches codexAccountMode on provider openai; this does not switch the physical Codex login."] }),
  operation("provider selected", "<name> [--set <id,id...>|--clear] [--json]", "Read or replace one provider's selected model allowlist.", {
    mutates: true, json: "envelope", routes: [get("/api/selected-models"), put("/api/selected-models")],
    flags: [text("--set", "Replace with comma-separated upstream IDs."), toggle("--clear", "Clear the allowlist to show all; exclusive with --set."),
      jsonFlag("Emit the selected view or receipt.")],
    details: ["Without a mutation flag this reads only. --clear sends models:[], not a model named -.",
      "Read JSON is the CLI projection {provider, selected: string[], available: string[]}, not the API's provider-keyed maps; missing entries become empty arrays. --set/--clear JSON returns the server's write receipt unchanged."] }),
  operation("provider import-cc-switch", "[--source <cc-switch.db|config.json>] [--provider <id>]... [--apply | --restore] [--allow-private-network] [--json]",
    "Preview, apply, or restore keyless CC-Switch provider entries locally.", {
    mutates: true, json: "payload",
    flags: [text("--source", "CC-Switch SQLite database or legacy JSON file; required for preview and apply."),
      text("--provider", "Repeatable source ID or target provider name filter."),
      toggle("--apply", "Write eligible keyless provider entries and record a rollback journal; requires a stopped proxy."),
      toggle("--restore", "Remove unedited keyless providers recorded by the active import journal; requires a stopped proxy."),
      toggle("--allow-private-network", "Permit loopback or private-network provider base URLs."), jsonFlag("Emit the preview, apply, or restore report as JSON.")],
    details: ["Projects values only from an explicit allowlist of non-secret metadata fields (provider IDs, app types, base URLs, wire dialects, and default models); source and embedded-config bytes are read transiently while secret fields, free-text names, and TOML comments are skipped at the byte level and never decoded into strings, written, or logged, and transient byte buffers are zeroed in finally.",
      "Only import from a trusted local CC-Switch source: apply prints every imported ID, model, and destination URL before writing, refuses SQLite hard links (nlink > 1) and non-empty -wal/-journal sidecars until CC-Switch is closed, and opens sources read-only with O_NOFOLLOW|O_NONBLOCK descriptor checks; restore inspects auth.json read-only at the byte level and retains any provider that was edited, selected as defaultProvider, or referenced by routing, combos, fallback policy, OAuth accounts, or API keys."] }),

  operation("models list", "[--provider <name>] [--json]", "List local configured and router-known models.", {
    mutates: false, json: "envelope", flags: [text("--provider", "Limit to a configured provider."), jsonFlag("Emit models and the local-catalog note.")],
    details: ["A bare models invocation is equivalent. Includes saved IDs, registry seeds, custom models and this process's discovery cache; use models live for the running catalog."] }),
  operation("models add",
    "<provider> <modelId> [--display-name <name>] [--context-window <tokens>] [--modalities <text,image,audio>] [--reasoning-efforts <levels|->] [--default-reasoning-effort <level|->] [--live] [--json]",
    "Add a custom model locally or explicitly on the running proxy.", {
    mutates: true, json: "envelope", routes: [post("/api/custom-models")],
    flags: [text("--display-name", "Custom display name without a slash."), numeric("--context-window", "Positive integer token count."),
      text("--modalities", "Comma-separated text, image, audio."),
      text("--reasoning-efforts", "Comma-separated supported levels; - inherits; an empty string declares no reasoning."),
      text("--default-reasoning-effort", "A declared level; - inherits."), toggle("--live", "Use the selected running proxy; omission retains local custom-model behavior."),
      jsonFlag("Emit the validated command result as JSON.")],
    details: ["Without --live, saves locally and opportunistically syncs only if a proxy is available. No proxy keeps the save successful with needsSync:true; attempted failure/refusal is nonzero. JSON is one safe save/sync receipt.",
      "Live add sends the same metadata to the server and returns its stored custom identity plus catalog outcome. Empty reasoning ladder differs from omitted/inherited metadata. No local fallback."] }),
  operation("models remove", "<customId|provider/modelId> [--yes] [--live] [--json]", "Remove an exact custom model locally or on the selected proxy.", {
    mutates: true, json: "envelope", routes: [get("/api/custom-models"), remove("/api/custom-models/{id}")],
    flags: [toggle("--yes", "Required for live or JSON deletion; local text mode retains its interactive confirmation."),
      toggle("--live", "Use the selected running proxy; omission retains local custom-model behavior."), jsonFlag("Emit the validated command result as JSON.")],
    details: ["Live selection uses the complete target custom roster and an exact stored ID or unambiguous provider/raw selector. Display labels, ID prefixes and encoded/raw collisions never choose a deletion target.",
      "One encoded stored-ID DELETE; no alternative-ID retry, local fallback or revision protection. Local JSON saves/syncs retain the same opportunistic policy as add."] }),
  operation("models list-custom", "[--json]", "List locally stored custom model definitions and their IDs.", {
    mutates: false, json: "payload", flags: [jsonFlag("Emit the local customModels array with full IDs.")],
    details: ["Reads local configuration, not the management API."] }),
  operation("models live", "[--provider <name>] [--free-only] [--json]", "Read the running proxy's model catalog.", {
    mutates: false, json: "payload", routes: [get("/api/models")],
    flags: [text("--provider", "Filter returned rows by provider."), toggle("--free-only", "Include only rows explicitly classified free."),
      jsonFlag("Emit the filtered catalog array.")] }),
  operation("models edit",
    "<custom-id> [--model-id <id>] [--display-name <name|->] [--context-window <tokens|0>] [--modalities <text,image,audio|->] [--reasoning-efforts <levels|->] [--default-reasoning-effort <level|->] [--json]",
    "Edit a custom model by its definition ID through the proxy.", {
    mutates: true, json: "payload", routes: [put("/api/custom-models/{id}")],
    flags: [text("--model-id", "Upstream model ID."), text("--display-name", "Custom definition name; - clears."),
      numeric("--context-window", "Safe token count; 0 clears. Unlike models set, - is invalid here."),
      text("--modalities", "Comma-separated modalities; - sends an empty list."),
      text("--reasoning-efforts", "Comma-separated levels; - inherits (null), empty string stores an empty ladder."),
      text("--default-reasoning-effort", "Default effort; - clears with null."), jsonFlag("Emit the management receipt.")],
    details: ["At least one edit is required. Operand is the custom definition ID from list-custom, not a provider/model selector. Discovered-model display-name overrides are a different resource."] }),
  operation("models enable", "<provider/model|native-model> [--native] [--json]", "Enable one routed or native catalog model.", {
    mutates: true, json: "payload", routes: [put("/api/model-visibility")],
    flags: [toggle("--native", "Treat the whole selector as a native OpenAI model ID."), jsonFlag("Emit the visibility receipt.")] }),
  operation("models disable", "<provider/model|native-model> [--native] [--json]", "Disable one routed or native catalog model.", {
    mutates: true, json: "payload", routes: [put("/api/model-visibility")],
    flags: [toggle("--native", "Treat the whole selector as a native OpenAI model ID."), jsonFlag("Emit the visibility receipt.")] }),
  operation("models provider", "<name> <on|off> [--json]", "Enable or disable all catalog rows for a provider.", {
    mutates: true, json: "payload", routes: [get("/api/models"), put("/api/model-visibility")], flags: [jsonFlag("Emit the visibility receipt.")],
    details: ["Reads targets from the live catalog first; refuses a provider without available models."] }),
  operation("models selected", "<provider> [--set <id,id...>|--clear] [--json]", "Read or replace a provider's selected model allowlist.", {
    mutates: true, json: "envelope", routes: [get("/api/selected-models"), put("/api/selected-models")],
    flags: [text("--set", "Replace the allowlist with comma-separated IDs."), toggle("--clear", "Send an empty list to show all; exclusive with --set."),
      jsonFlag("Emit the selected view or receipt.")],
    details: ["Without --set or --clear this only reads. A literal - is not the clear spelling.",
      "Read JSON is the CLI projection {provider, selected: string[], available: string[]}, not the API's provider-keyed maps; missing entries become empty arrays. --set/--clear JSON returns the server's write receipt unchanged."] }),
  operation("models preset show", "[--provider <name>] [--json]", "Inspect shipped model presets and applied versions.", {
    mutates: false, json: "payload", routes: [get("/api/model-presets")],
    flags: [text("--provider", "Project a single provider's preset."), jsonFlag("Emit the preset view.")] }),
  operation("models preset apply", "<provider> [--all] [--json]", "Apply a provider's curated model preset or show all models.", {
    mutates: true, json: "payload", routes: [put("/api/model-presets")],
    flags: [toggle("--all", "Use mode all instead of preset."), jsonFlag("Emit the application receipt.")],
    details: ["An empty preset match preserves the previous selection and reports fallback; do not interpret it as successful narrowing."] }),
  operation("models new-policy", "[on|off|admit] [--provider <name>] [--json]", "Read or set the policy for newly discovered models.", {
    mutates: true, json: "payload", routes: [get("/api/model-discovery"), put("/api/model-discovery")],
    flags: [text("--provider", "Scope the read/write to a provider; omitted means global."), jsonFlag("Emit the policy view or receipt.")],
    details: ["No state operand means read only. Writes on, off or admit; admit appends new arrivals to a provider's custom selectedModels and never widens a preset-derived selection. No inherit/clear operand is implemented."] }),
  operation("models new-arrivals", "[--json]", "Read recent model discoveries.", {
    mutates: false, json: "payload", routes: [get("/api/model-discovery")], flags: [jsonFlag("Emit recentArrivals grouped by provider.")] }),
  operation("models acknowledge", "(<provider/model>... | --provider <name>) [--json]", "Clear chosen models, or all of one provider's models, from the recent arrivals.", {
    mutates: true, json: "envelope", routes: [get("/api/model-discovery"), post("/api/model-discovery/acknowledge")],
    flags: [text("--provider", "Acknowledge every recent arrival of this provider; exclusive with named models."),
      jsonFlag("Emit acknowledged ids, the remaining count and the catalog outcome.")],
    details: ["Names are the provider/model form printed by models new-arrivals, from one provider per command. A model that is not a recent arrival, or an unknown provider, is refused with exit 4 and nothing is changed.",
      "Acknowledging does not enable, disable or select a model. The list is read back, and an unconfirmed write exits 1. So does a failed, pending or degraded catalog refresh, although the arrivals are already cleared; run ocx sync instead of repeating the command."] }),
  operation("models discover", "<provider> [--json]", "Re-fetch one provider's live model list now and report new arrivals.", {
    mutates: true, json: "payload", routes: [post("/api/model-discovery/refresh")], flags: [jsonFlag("Emit discovery status, newArrivals and recentArrivals.")],
    details: ["Refreshes one provider's model list. New models follow the configured new-model policy. If discovery is already running for that provider, the route returns HTTP 409 (`discovery_in_progress`). During cooldown it returns the recorded failure. Providers with liveModels off report applicable:false."] }),
  operation("models context status", "[--json]", "Read routed-provider context caps.", {
    mutates: false, json: "payload", routes: [get("/api/provider-context-caps")], flags: [jsonFlag("Emit context settings.")] }),
  operation("models context value", "<tokens> [--set-all] [--json]", "Set the default routed-provider context cap value.", {
    mutates: true, json: "payload", routes: [put("/api/provider-context-caps")],
    flags: [toggle("--set-all", "Also apply the value to every routed provider."), jsonFlag("Emit the context receipt.")],
    details: ["Tokens must be a positive safe integer; separators _ and , are accepted. Without --set-all only the default for future toggles changes."] }),
  operation("models context provider", "<provider> <on|off> [--value <tokens>] [--json]", "Toggle one provider's context cap, optionally choosing its value.", {
    mutates: true, json: "payload", routes: [put("/api/provider-context-caps")],
    flags: [numeric("--value", "Positive integer; only valid with on."), jsonFlag("Emit the context receipt.")],
    details: ["off disables this provider's cap; --value is not a global value change."] }),
  operation("models context all", "<on|off> [--json]", "Enable or disable caps for all routed providers.", {
    mutates: true, json: "payload", routes: [put("/api/provider-context-caps")], flags: [jsonFlag("Emit the context receipt.")] }),
  operation("models shadow status", "[--json]", "Read shadow-call settings.", {
    mutates: false, json: "payload", routes: [get("/api/shadow-call-settings")], flags: [jsonFlag("Emit shadow-call settings.")] }),
  operation("models shadow set", "[model|-] [--enabled <on|off>] [--follow-conversation <provider=model,...|off>] [--json]", "Set the shadow-call model or enabled state.", {
    mutates: true, json: "payload", routes: [put("/api/shadow-call-settings")],
    flags: [text("--enabled", "on or off; takes a value."), text("--follow-conversation", "provider=model pairs, or off; takes a value."), jsonFlag("Emit the settings receipt.")],
    details: ["At least a model, --enabled or --follow-conversation is required; - clears the model with an empty string. Enabling shadow calls can cause subsequent inference calls.",
      "--follow-conversation sends a helper call to the model mapped to the provider of its conversation's last ordinary turn; unknown conversations keep the fixed model."] }),
  operation("models auto-review status", "[--json]", "Read the global auto-review model and enabled state.", {
    mutates: false, json: "payload", routes: [get("/api/auto-review-settings")], flags: [jsonFlag("Emit auto-review settings.")] }),
  operation("models auto-review set", "[model|-] [--enabled <on|off>] [--json]", "Set the global auto-review model or enabled state.", {
    mutates: true, json: "payload", routes: [put("/api/auto-review-settings")],
    flags: [text("--enabled", "on or off; takes a value."), jsonFlag("Emit the settings receipt.")],
    details: ["At least a model or --enabled is required; - clears the model with an empty string. Human output points to ocx sync when a catalog refresh can be retried and asks operators to resolve a failed refresh before syncing."] }),

  operation("alias list", "[--json]", "Read provider and model aliases.", {
    mutates: false, json: "payload", routes: [get("/api/aliases")], flags: [jsonFlag("Emit alias maps and provenance.")] }),
  operation("alias set", "<provider|provider/native-model-id> <alias> [--json]", "Assign a provider or upstream model alias.", {
    mutates: true, json: "payload", routes: [put("/api/providers/{provider}/alias"), put("/api/providers/{provider}/model-aliases")],
    flags: [jsonFlag("Emit the alias receipt.")], details: ["The first slash separates provider from the complete upstream model ID."] }),
  operation("alias rm", "<provider|provider/native-model-id> [--json]", "Clear a provider or model alias.", {
    mutates: true, json: "payload", routes: [put("/api/providers/{provider}/alias"), put("/api/providers/{provider}/model-aliases")],
    flags: [jsonFlag("Emit the alias removal receipt.")], details: ["Provider clear sends alias:null; model clear sends remove:[modelId]."] }),
  operation("alias defaults", "<on|off> [--provider <name>] [--json]", "Toggle built-in model aliases globally or for a provider.", {
    mutates: true, json: "payload", routes: [put("/api/default-aliases")],
    flags: [text("--provider", "Limit the toggle to one provider."), jsonFlag("Emit the alias settings receipt.")] }),
  operation("alias template set", "<provider> <template> [--json]", "Set a provider's opt-in alias template for models without an alias.", {
    mutates: true, json: "payload", routes: [put("/api/providers/{provider}/alias-template")],
    flags: [jsonFlag("Emit the receipt with the generated and skipped preview.")],
    details: ["Only the literal {providerAlias} and {modelBasename} placeholders are allowed, and {modelBasename} is required. Aliases are derived when models resolve and never written to config. Manual and built-in aliases win; a generated name that collides with anything already claimed is skipped, never renamed."] }),
  operation("alias template rm", "<provider> [--json]", "Remove a provider's alias template; its generated aliases disappear at once.", {
    mutates: true, json: "payload", routes: [put("/api/providers/{provider}/alias-template")], flags: [jsonFlag("Emit the receipt.")] }),
  operation("alias template show", "[<provider>] [--json]", "Read configured alias templates.", {
    mutates: false, json: "payload", routes: [get("/api/aliases")], flags: [jsonFlag("Emit the template map, or one provider's template.")] }),

  { command: ["provider", "pacing"],
    usage: "ocx provider pacing <name> [--json]; ocx provider pacing <name> [--enabled <on|off>] [--rpm <number>] [--min-interval-ms <integer>] [--max-concurrent <integer>] [--json]; ocx provider pacing <name> --file <FILE|-> [--json]",
    summary: "Read request pacing rules/status or explicitly replace the configured block.",
    routes: [get("/api/config"), get("/api/provider-request-pacing"), patch("/api/providers")],
    flags: [text("--enabled", "on or off; numeric changes never implicitly enable."), numeric("--rpm", "Fractional requests per minute, from 1/60 to 60000."),
      numeric("--min-interval-ms", "Positive integer delay, at most 3600000."), numeric("--max-concurrent", "Positive integer concurrency cap."),
      text("--file", "Complete rules JSON, or - for bounded non-TTY stdin; exclusive with scalar flags."), jsonFlag()],
    mutates: true, json: "envelope",
    details: ["Read returns {provider,rules,status}; rules:null means no configured block, not an unavailable target.",
      "Scalar edits preserve model rules observed from the pinned config; PATCH replaces the block and can overwrite an intervening edit. Use snapshot/apply for public-baseline CAS.",
      "File mode validates a complete non-null rules block and writes without a prior rule read. Pacing limits reject zero."] },
  { command: ["provider", "snapshot"], usage: "ocx provider snapshot [--json]", summary: "Read the non-secret provider editor snapshot from the running proxy.",
    routes: [get("/api/config")], flags: [jsonFlag()], mutates: false, json: "envelope",
    details: ["Emits exactly {defaultProvider,providers}, validating the canonical editor DTO after removing only GUI display markers. Unexpected secret/unknown fields fail closed.",
      "Save this JSON as the baseline for apply; it is not raw config export and carries no cross-invocation target identity. Use the intended host/context."] },
  { command: ["provider", "apply"], usage: "ocx provider apply --baseline <FILE|-> --file <FILE|-> [--yes] [--json]",
    summary: "Apply a provider editor document with the server public-baseline conflict check.", routes: [put("/api/providers")],
    flags: [{ name: "--baseline", value: "string", summary: "Original non-secret provider snapshot.", required: true },
      { name: "--file", value: "string", summary: "Edited next snapshot.", required: true },
      toggle("--yes", "Required for removals or renames within the submitted provider roster."), jsonFlag()],
    mutates: true, json: "payload",
    details: ["Both documents must contain exactly defaultProvider and providers, with no credential/derived/unknown fields. At most one source may be stdin; each input and the complete serialized body are bounded to 4 MiB, with a 30-second read deadline.",
      "Sends one {baseline,next} PUT. Stale baseline is exit 5; no automatic refresh, rebase, retry or local fallback.",
      "Batch removal preserves the server batch contract and does not promise single-provider DELETE OAuth cleanup. Saved-but-unconverged catalog outcomes remain visible and nonzero."] },

  { command: ["models", "display-name"], usage: "ocx models display-name <provider/raw-model> (--set <text> | --clear) [--json]",
    summary: "Set or clear one raw upstream model display-name override.", routes: [put("/api/providers/{provider}/model-display-names")],
    flags: [text("--set", "Nonblank display label; exclusive with --clear."), toggle("--clear", "Send null to clear the override."),
      jsonFlag("Emit the validated command result as JSON.")],
    mutates: true, json: "envelope",
    details: ["Split only the first provider slash; the remaining model ID is raw upstream identity, not a guessed public alias or encoded suffix.",
      "A recognized saved-but-failed catalog HTTP503 retains its safe receipt and exits1; no retry or rollback claim."] },
  { command: ["models", "order", "status"], usage: "ocx models order status [--json]", summary: "Read saved picker order, routed candidates and featured state.",
    routes: [get("/api/subagent-models")], flags: [jsonFlag("Emit the validated command result as JSON.")], mutates: false, json: "envelope",
    details: ["Preserves native IDs in saved order. pickerAvailable is routed-only; unknown featured state is not an empty successful roster."] },
  { command: ["models", "order", "set"], usage: "ocx models order set (--models <csv> | --mode <default|alphabetical|provider|most-used>) [--json]",
    summary: "Replace the routed picker order with an explicit list or sort mode.",
    routes: [get("/api/subagent-models"), get("/api/models"), get("/api/usage"), put("/api/subagent-models")],
    flags: [text("--models", "Complete unique routed candidate permutation, preserving the exact featured prefix; exclusive with --mode."),
      text("--mode", "default clears; alphabetical, provider and most-used compute complete routed orders."), jsonFlag("Emit the validated command result as JSON.")],
    mutates: true, json: "envelope",
    details: ["Manual/preset replacement refuses a native-inclusive saved order until explicit reset/default. It never edits the featured models/force fields.",
      "Manual mode rechecks settings and identities before PUT and refuses observed drift; this is not server CAS. Raw/encoded ambiguities and missing identities refuse before writing.",
      "Most-used reads all/all usage, uses requested model identities and refuses incomplete evidence. Presets retain unranked candidates. A saved receipt does not prove client convergence."] },
  { command: ["models", "order", "reset"], usage: "ocx models order reset [--json]", summary: "Clear saved picker ordering and its mode.",
    routes: [put("/api/subagent-models")], flags: [jsonFlag("Emit the validated command result as JSON.")], mutates: true, json: "envelope",
    details: ["Sends only pickerOrder:null and pickerOrderMode:null. Explicitly clears native-inclusive order as well; does not change featured models or force selection."] },
];
