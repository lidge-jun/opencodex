import type { Capability, CapabilityFlag } from "./capability-types";

const text = (name: string, summary: string): CapabilityFlag => ({ name, value: "string", summary });
const toggle = (name: string, summary: string): CapabilityFlag => ({ name, value: "boolean", summary });
const numeric = (name: string, summary: string): CapabilityFlag => ({ name, value: "number", summary });
const jsonFlag = (): CapabilityFlag => toggle("--json", "Emit the local result as JSON.");

const LAB_SCOPE = "Local Lab helpers and storage only; no management HTTP. Remote/live-proxy equivalence is not implied.";
const NO_PROBES = "Read commands do not start probes or scheduler ticks.";

type Options = Pick<Capability, "mutates" | "details">
  & Partial<Pick<Capability, "flags">>;

function lab(path: string, args: string, summary: string, options: Options): Capability {
  const { mutates, flags = [], details = [] } = options;
  const usage = `ocx ${path} ${args}`;
  return { command: path.split(" "), usage, summary, routes: [], flags: [...flags, jsonFlag()], mutates, json: "envelope", details: [LAB_SCOPE, ...details] };
}

export const LAB_CAPABILITIES: readonly Capability[] = [
  lab("lab status", "[--json]", "Read local Lab projection status.", { mutates: false }),
  lab("lab verdicts",
    "[--subject <subject>] [--layer <layer>] [--suite <suite>] [--verdict <verdict>] [--from <ms>] [--to <ms>] [--limit <n>] [--cursor <cursor>] [--json]",
    "Read local Lab verdicts.", {
    mutates: false,
    flags: [text("--subject", "Exact subject ID."), text("--layer", "Evidence layer."), text("--suite", "Suite ID."), text("--verdict", "Compatibility verdict."),
      numeric("--from", "Inclusive timestamp in milliseconds."), numeric("--to", "Timestamp upper bound in milliseconds."), numeric("--limit", "Positive page size."),
      text("--cursor", "Opaque page cursor.")],
    details: [NO_PROBES] }),
  lab("lab subjects", "[--kind <kind>] [--limit <n>] [--cursor <cursor>] [--json]", "Read local Lab subjects.", {
    mutates: false, flags: [text("--kind", "Subject kind."), numeric("--limit", "Positive page size."), text("--cursor", "Opaque page cursor.")], details: [NO_PROBES] }),
  lab("lab observations",
    "[--subject <subject>] [--layer <layer>] [--suite <suite>] [--scenario <scenario>] [--outcome <outcome>] [--execution-mode <execution-mode>] [--from <ms>] [--to <ms>] [--limit <n>] [--cursor <cursor>] [--json]",
    "Read local Lab observations.", {
    mutates: false,
    flags: [text("--subject", "Exact subject ID."), text("--layer", "Evidence layer."), text("--suite", "Suite ID."), text("--scenario", "Scenario ID."),
      text("--outcome", "Observation outcome."), text("--execution-mode", "Execution mode."), numeric("--from", "Inclusive timestamp in milliseconds."),
      numeric("--to", "Timestamp upper bound in milliseconds."), numeric("--limit", "Positive page size."), text("--cursor", "Opaque page cursor.")],
    details: [NO_PROBES] }),
  lab("lab events", "[--event-kind <event-kind>] [--subject <subject>] [--from <ms>] [--to <ms>] [--excluded <true|false>] [--limit <n>] [--cursor <cursor>] [--json]",
    "Read local Lab events.", {
    mutates: false,
    flags: [text("--event-kind", "Event kind."), text("--subject", "Exact subject ID."), numeric("--from", "Inclusive timestamp in milliseconds."),
      numeric("--to", "Timestamp upper bound in milliseconds."), text("--excluded", "true or false; takes a value."), numeric("--limit", "Positive page size."),
      text("--cursor", "Opaque page cursor.")],
    details: [NO_PROBES] }),
  lab("lab artifacts", "[--status <status>] [--artifact-class <artifact-class>] [--limit <n>] [--cursor <cursor>] [--json]", "Read local Lab artifacts.", {
    mutates: false,
    flags: [text("--status", "present, corrupt or purged_unavailable."), text("--artifact-class", "Artifact class."), numeric("--limit", "Positive page size."),
      text("--cursor", "Opaque page cursor.")],
    details: [NO_PROBES] }),
  lab("lab catalog", "[--layer <layer>] [--suite <suite>] [--json]", "Read local Lab catalog.", {
    mutates: false, flags: [text("--layer", "Evidence layer."), text("--suite", "Suite ID.")], details: [NO_PROBES] }),
  lab("lab subject", "<subjectId> [--json]", "Inspect one local Lab subject.", { mutates: false }),
  lab("lab event", "<eventId> [--json]", "Inspect one local Lab event.", { mutates: false }),
  lab("lab artifact", "<digest> [--json]", "Inspect one local Lab artifact.", { mutates: false }),
  lab("lab production-signals", "--subject <id> [--limit <n>] [--json]", "Read passive production context for one exact Lab route subject.", {
    mutates: false, flags: [{ name: "--subject", value: "string", summary: "Exact Lab route subject ID.", required: true }, numeric("--limit", "Positive page size.")],
    details: ["Passive production context is not verification evidence."] }),
  lab("lab public preview", "--event <eventId> [--event <eventId> ...] [--json]", "Preview unsigned local public evidence.", {
    mutates: false, flags: [{ name: "--event", value: "string", summary: "Event ID; repeat for multiple records.", required: true }],
    details: ["No remote publishing occurs. Preview creates no publisher key; export can create local signing identity and bundle files."] }),
  lab("lab public export", "--event <eventId> [--event <eventId> ...] [--json]", "Export signed local public evidence.", {
    mutates: true, flags: [{ name: "--event", value: "string", summary: "Event ID; repeat for multiple records.", required: true }],
    details: ["No remote publishing occurs. Preview creates no publisher key; export can create local signing identity and bundle files."] }),
  lab("lab public verify", "--file <bundle.json> [--json]", "Verify a public evidence file.", {
    mutates: false, flags: [{ name: "--file", value: "string", summary: "Public evidence bundle path.", required: true }],
    details: ["Signature validity proves integrity/continuity, not local verification.", "A verification failure emits its structured summary and then returns nonzero."] }),
  lab("lab public import", "--file <bundle.json> [--json]", "Import public evidence as untrusted community context.", {
    mutates: true, flags: [{ name: "--file", value: "string", summary: "Public evidence bundle path.", required: true }],
    details: ["Signature validity proves integrity/continuity, not local verification.", "Imported community evidence never becomes locally verified evidence."] }),
  lab("lab public community", "[--json]", "List local untrusted community evidence context.", { mutates: false }),
  { command: ["lab", "automation", "status"], usage: "ocx lab automation [status] [--json]", summary: "Read local automation policy, queue and run state.", routes: [],
    flags: [jsonFlag()], mutates: false, json: "envelope",
    details: ["Local Lab helpers and storage only; no management HTTP. Remote/live-proxy equivalence is not implied."] },
  lab("lab automation enable", "[--protocol] [--live] [--json]", "Enable local Lab automation layers.", {
    mutates: true, flags: [toggle("--protocol", "Select protocol conformance."), toggle("--live", "Select live route compatibility; may spend upstream quota.")],
    details: ["These flags already exist in the local handler. With neither flag, preserve current layer selection; with either flag, select only requested layers.",
      "Persists local policy, reconciles the queue and starts a scheduler in this CLI process; this is not a remote scheduler control API. Task-effectiveness background remains disabled."] }),
  lab("lab automation disable", "[--json]", "Disable local Lab automation.", {
    mutates: true, details: ["Persists disabled policy, reconciles the local queue and stops this process scheduler."] }),
  lab("lab automation runs", "[--limit <n>] [--cursor <c>] [--json]", "List locally persisted automation runs.", {
    mutates: false, flags: [numeric("--limit", "Positive page size."), text("--cursor", "Opaque page cursor.")] }),
  lab("lab run", "--layer <protocol_conformance|live_route_compatibility|task_effectiveness> --scenario <id> [--provider <name>] [--model <id>] [--json]",
    "Plan and enqueue an explicit local Lab run.", {
    mutates: true,
    flags: [{ name: "--layer", value: "string", summary: "Evidence layer.", required: true }, { name: "--scenario", value: "string", summary: "Scenario ID.", required: true },
      text("--provider", "Configured provider name."), text("--model", "Model ID.")],
    details: ["The live-route layer installs a production route executor and can spend upstream quota. Explicit operator authorization is required for probes.",
      "An enqueued run receipt is not a completed verification. No run-cancel or full policy/routes editor is claimed."] }),
];
