import type { Capability, CapabilityFlag, CapabilityRoute } from "./capability-types";

const get = (path: string): CapabilityRoute => ({ method: "GET", path });
const post = (path: string): CapabilityRoute => ({ method: "POST", path });
const put = (path: string): CapabilityRoute => ({ method: "PUT", path });

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const jsonFlag = (summary: string): CapabilityFlag => toggle("--json", summary);

function setting(path: string, summary: string, options: Pick<Capability, "routes" | "flags" | "details" | "usage">): Capability {
  const { routes, flags, ...help } = options;
  return { command: path.split(" "), summary, routes, flags, mutates: true, json: "payload", ...help };
}

/** Rows that read or change saved agent, Claude Code and protocol settings. */
export const SETTINGS_CAPABILITIES: readonly Capability[] = [
  setting("claude config", "Read or update Claude Code settings, including independent CLI first-party routing.", {
    routes: [get("/api/claude-code"), put("/api/claude-code")],
    flags: [text("--enabled", "on or off."), text("--auth-mode", "auto, proxy or subscription."), text("--system-env", "on or off."), text("--fast-mode", "on or off."),
      text("--auto-context", "on or off."), text("--compact-window", "Positive token count or default to clear."), text("--context-accounting", "1m (default) or 200k."),
      text("--inject-agents", "on or off."), text("--native-passthrough", "on or off; off routes bare Claude models through opencodex instead of Claude Code's own login."),
      text("--small-fast-model", "Model ID; - clears."), text("--model-map", "Comma-separated from=to mappings; - clears."),
      text("--classifier-model", "Auto Mode classifier route (provider/model); - clears."),
      text("--classifier-fallbacks", "Comma-separated fallback classifier routes; - clears."),
      text("--classifier-stage1", "Stage-1 fast-screen route (provider/model or native); - clears."),
      text("--classifier-effort", "Stage-2/default classifier effort (none..max); - clears."),
      text("--classifier-stage1-effort", "Stage-1 classifier effort (none..max); - clears."), text("--blocked-skills", "Comma-separated names; - clears."),
      text("--web-model", "Model ID; - clears."), text("--web-backend", "openai, anthropic, xai, gemini, exa, context-dev or -."), text("--vision-model", "Model ID; - clears."),
      text("--vision-backend", "openai, anthropic or -."), text("--first-party", "on or off; must be the only setting."),
      text("--tier-model", "opus, sonnet, haiku or fable =model, repeatable; - as the model clears. Must be the only setting."),
      toggle("--yes", "Save the --tier-model change. Without it the change is only shown."), jsonFlag("Emit the result as JSON.")],
    details: ["At least one setting is required. --first-party must be set alone and writes Claude settings immediately.",
      "Clear both helper model and backend with - to restore inheritance. Preserve shared_proxy_retained warnings.",
      "--tier-model without --yes sends no write. Its JSON is {saved, changes, warnings}; tiers you do not name keep their value."],
    usage: "ocx claude config status [--json]; ocx claude config set [--enabled <on|off>] [--auth-mode <auto|proxy|subscription>] [--system-env <on|off>] [--fast-mode <on|off>] [--auto-context <on|off>] [--compact-window <tokens|default>] [--context-accounting <1m|200k>] [--inject-agents <on|off>] [--native-passthrough <on|off>] [--small-fast-model <id|->] [--model-map <from=to,...|->] [--classifier-model <id|->] [--classifier-fallbacks <id,id|->] [--classifier-stage1 <id|native|->] [--classifier-effort <none|minimal|low|medium|high|xhigh|max|->] [--classifier-stage1-effort <none|minimal|low|medium|high|xhigh|max|->] [--blocked-skills <name,name|->] [--web-model <id|->] [--web-backend <openai|anthropic|xai|gemini|exa|context-dev|->] [--vision-model <id|->] [--vision-backend <openai|anthropic|->] [--json]; or ocx claude config set --first-party <on|off> [--json]; or ocx claude config set --tier-model <opus|sonnet|haiku|fable>=<model|-> [--tier-model ...] [--yes] [--json]" }),
  setting("claude config tier-defaults", "Preview the saved Claude tier defaults against Claude's own settings.json, and write them there with --yes.", {
    routes: [get("/api/claude-code/model-defaults"), post("/api/claude-code/model-defaults")],
    flags: [toggle("--yes", "Apply the change. Without it the command only previews."), text("--plan-fingerprint", "With --yes: apply only if this preview is still current."),
      jsonFlag("Emit the preview or the apply result as JSON.")],
    details: ["Save the models first with ocx claude config set --tier-model. Tiers with no saved model are left alone.",
      "The write changes settings.json on the machine that runs the proxy and keeps a backup of the previous file. A preview that is out of date exits 5 and applies nothing."],
    usage: "ocx claude config tier-defaults [--yes [--plan-fingerprint <token>]] [--json]" }),

  setting("agent subagents force", "Force Claude Code subagents onto one exposed model at the next routed launch; - clears.", {
    routes: [put("/api/subagent-models")], flags: [jsonFlag("Emit the saved force setting.")],
    details: ["Requires Claude Code 2.1.257+. Plain claude, forks, inherit skills, the main model and small-fast sidecars are unaffected."],
    usage: "ocx agent subagents force <model|-> [--json]" }),
  setting("agent request-user-input", "Show or set whether default mode may ask the operator a question mid-task.", {
    routes: [get("/api/codex-auth/features/default-mode-request-user-input"), put("/api/codex-auth/features/default-mode-request-user-input")],
    flags: [jsonFlag("Emit the feature state as JSON.")], details: ["A bare invocation reads and never writes."], usage: "ocx agent request-user-input [on|off] [--json]" }),
  setting("agent roles",
    "omo (Codex / LazyCodex): show each Codex agent role's model pin, set one role's model in its TOML and in omo.jsonc, suggest a model for every role, or restore an earlier point.", {
    routes: [get("/api/codex-agent-roles"), put("/api/codex-agent-roles/{role}"), post("/api/codex-agent-roles/auto-assign"), get("/api/codex-agent-roles/history"),
      { method: "DELETE", path: "/api/codex-agent-roles/history" }, post("/api/codex-agent-roles/history/restore/preview"), post("/api/codex-agent-roles/history/restore")],
    flags: [jsonFlag("Emit the role list, the write result, the proposals, the restore points or the restore plan as JSON."),
      text("--effort", "set: also write the role's reasoning effort."), text("--model", "suggest: size the roles with this model instead of the Codex default model."),
      toggle("--apply", "suggest: write every proposal through the role model write."),
      toggle("--yes", "history restore: write the previewed restore; history remove: required."),
      toggle("--confirm-drift", "history restore: also replace values changed outside opencodex.")],
    details: ["A bare invocation reads and never writes.",
      "Requires Codex-based omo (LazyCodex): the omo@sisyphuslabs Codex plugin enabled in config.toml and installed; otherwise status lists no roles, and set and suggest are refused.",
      "set rewrites only the root model value of $CODEX_HOME/agents/<role>.toml, plus model_reasoning_effort with --effort; omo.jsonc gets the same model and, when LazyCodex has that level, the effort as reasoning; its comments and formatting stay, and it is skipped when absent or invalid.",
      "suggest sizes every role with one model call and prints proposals without writing; --apply writes each proposed model and effort.",
      "history lists restore points; history restore previews without --yes, and with it puts every role changed since that point back in its TOML and omo.jsonc, all files or none. The newest point cannot be removed."],
    usage: "ocx agent roles [status] [--json]; ocx agent roles set <role> <model> [--effort <level>] [--json]; ocx agent roles suggest [--model <id>] [--apply] [--json]; ocx agent roles history [restore <batch> [--yes [--confirm-drift]]|remove <batch> --yes] [--json]" }),
  setting("agent injection", "Show or set the delegation model and effort, or suggest both for a described piece of delegated work.", {
    routes: [get("/api/injection-model"), put("/api/injection-model"), post("/api/injection-model/suggest")],
    flags: [jsonFlag("Emit the delegation settings, the write result or the proposal as JSON."),
      text("--model", "set: the delegation model, - clears it. suggest: size the work with this model instead of the Codex default model."),
      text("--effort", "set: the delegation reasoning effort, - clears it."), text("--prompt", "set: a custom guidance prompt, - clears it."),
      text("--guidance", "set: on or off for OpenCodex delegation guidance."),
      text("--any-model", "set: on or off for sending the agent every enabled model id, so it can run a sub-agent on any model the user names."),
      toggle("--apply", "suggest: write the proposed model and effort through the delegation settings write."),
      text("--sync-codex-defaults", "set only: enable/disable the existing model-dependent default-sync policy.")],
    details: ["guidance aliases injection. Bare invocation reads; use explicit status before --json. set requires at least one setting and - clears model, effort or prompt.",
      "suggest may spend a model call; it writes no settings unless --apply is explicitly supplied. Preserve unsized/unassigned/already-set outcomes.",
      "Default-sync edits return actual normalized model/effort/prompt/guidance/default-sync state; they do not promise a client catalog rewrite. Clearing a model also clears dependent settings under server validation."],
    usage: "ocx agent injection status [--json]; ocx agent injection set [--model <id|->] [--effort <level|->] [--prompt <text|->] [--guidance <on|off>] [--any-model <on|off>] [--sync-codex-defaults <on|off>] [--json]; ocx agent injection suggest <work description> [--model <id>] [--apply] [--json]" }),

  setting("api policy", "Read the protocol policy, or change the Messages and Gemini surfaces, unrepresentable policy, forced tool choice policy and rollout switches.", {
    routes: [get("/api/protocols"), { method: "PATCH", path: "/api/protocols/settings" }],
    flags: [text("--messages", "Open or close the Messages API: on or off. Off also turns the Claude integration off."),
      text("--gemini", "Open or close the Gemini API: on or off."),
      text("--unrepresentable", "legacy keeps today's behavior; reject refuses a request its path cannot carry."),
      text("--forced-tool-choice", "For Claude models that reject a forced tool_choice: refuse answers 400, auto sends auto instead, default refuses except for OpenCode 1.x."),
      text("--rollout", "One switch as name=on or name=off; repeatable. Every switch defaults off except antigravityDirect."),
      jsonFlag("Emit the resulting GET /api/protocols body.")],
    details: ["A bare invocation reads and never writes.", "A setting flag changes the operator's config; run it only when the operator asks for that change."],
    usage: "ocx api policy [--messages <on|off>] [--gemini <on|off>] [--unrepresentable <legacy|reject>] [--forced-tool-choice <default|refuse|auto>] [--rollout <switch>=<on|off>]... [--json]" }),
];
