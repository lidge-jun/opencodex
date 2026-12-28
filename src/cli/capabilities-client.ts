import type { Capability, CapabilityFlag, CapabilityRoute } from "./capability-types";

const JSON_FLAG: CapabilityFlag = { name: "--json", value: "boolean", summary: "Emit the result as JSON." };
const PROFILE_FLAG: CapabilityFlag = { name: "--profile", value: "string", summary: "Aside account ID or Hermes profile name; no other client has profiles." };
const FINGERPRINT_FLAG: CapabilityFlag = { name: "--plan-fingerprint", value: "string", summary: "Token of a matching preview; the change is refused when the preview went stale." };
const PREVIEW_FLAG: CapabilityFlag = { name: "--preview", value: "boolean", summary: "Clients with a managed file: show the change without making it." };

const READS: readonly CapabilityRoute[] = [
  { method: "GET", path: "/api/native-integrations" },
  { method: "GET", path: "/api/gateway-clients" },
  { method: "GET", path: "/api/native-integrations/cursor" },
  { method: "GET", path: "/api/client-integrations" },
];
const PROFILE_LISTS: readonly CapabilityRoute[] = [
  { method: "GET", path: "/api/client-integrations/aside/profiles" },
  { method: "GET", path: "/api/client-integrations/hermes/profiles" },
];
const FILE_READS: readonly CapabilityRoute[] = [
  { method: "GET", path: "/api/client-integrations/{clientId}" },
  { method: "GET", path: "/api/client-integrations/aside/profiles/{profileId}" },
];
const RECOVERIES: readonly CapabilityRoute[] = [
  { method: "POST", path: "/api/client-integrations/recover" },
  { method: "POST", path: "/api/client-integrations/aside/profiles/{profileId}/recover" },
];
const SWITCHES: readonly CapabilityRoute[] = [
  { method: "PUT", path: "/api/client-integrations/{clientId}" },
  { method: "PUT", path: "/api/client-integrations/aside/profiles" },
  { method: "PUT", path: "/api/client-integrations/aside/profiles/{profileId}" },
  { method: "PUT", path: "/api/native-integrations/claude" },
  { method: "PUT", path: "/api/native-integrations/claude-desktop" },
  { method: "PUT", path: "/api/native-integrations/codex" },
  { method: "PUT", path: "/api/native-integrations/grok" },
];
const PREVIEWS: readonly CapabilityRoute[] = [
  { method: "POST", path: "/api/client-integrations/preview" },
  { method: "POST", path: "/api/client-integrations/aside/profiles/{profileId}/preview" },
];
const SCOPE = "This Home's own decision, like the dashboard switch. On a Remote Link Child it is refused with the Home command.";

/**
 * The verbs of ocx client that the older spelling did not have. Like ocx connections, the rows are filed under
 * integration, and usage names the top-level spelling. client-help.ts describes what each spelling accepts.
 */
export const CLIENT_CAPABILITIES: readonly Capability[] = [
  {
    command: ["integration", "client", "list"],
    usage: "ocx client [list] [--json]",
    summary: "List every client OpenCodex can connect with its state.",
    routes: READS,
    flags: [JSON_FLAG],
    mutates: false,
    json: "envelope",
    details: [
      "This is ocx client list. The older ocx integration client list is an alias of its status command: it covers only clients with a managed file and keeps its own shape.",
      "ocx client status <client> reads one of them in full.",
      "JSON schema ocx.clients/1: clients with clientId, family (native, gateway, observed or file), unifiedState, installed, desiredEnabled and configPath, and unavailable for sources that could not be read.",
      "unifiedState is off, on, modified, conflict, recovering or unavailable. A source that cannot be read exits 1, and the other rows are still printed.",
    ],
  },
  {
    command: ["integration", "client", "on"],
    usage: "ocx client on <client> [--profile <id>] [--overwrite-conflict] [--preview | --plan-fingerprint <token>] [--json]",
    summary: "Connect a client, adding only OpenCodex's own settings.",
    routes: [...SWITCHES, { method: "POST", path: "/api/gateway-clients/{id}/connect" }, ...PREVIEWS],
    flags: [
      PROFILE_FLAG,
      { name: "--overwrite-conflict", value: "boolean", summary: "Clients with a managed file: replace settings OpenCodex does not own. Without it a conflict is refused." },
      PREVIEW_FLAG, FINGERPRINT_FLAG,
      { name: "--model", value: "string", summary: "Antigravity only: default model to write." },
      { name: "--model-names", value: "string", summary: "Hermes and Command Code only: alias or routed." },
      { name: "--reasoning-default", value: "string", summary: "Droid only: repeat MODEL=EFFORT to replace the saved defaults." },
      { name: "--clear-reasoning-defaults", value: "boolean", summary: "Droid only: clear the saved defaults." },
      JSON_FLAG,
    ],
    mutates: true,
    json: "payload",
    details: ["ocx client enable is an alias; the older ocx integration client enable keeps its own output. Cursor is connected inside Cursor and is refused here.", "Aside without --profile switches every profile; a partial result exits 1. --preview and --plan-fingerprint need one profile.", SCOPE],
  },
  {
    command: ["integration", "client", "off"],
    usage: "ocx client off <client> [--profile <id>] [--preview | --plan-fingerprint <token>] [--json]",
    summary: "Disconnect a client, removing only what OpenCodex wrote.",
    routes: [...SWITCHES, { method: "POST", path: "/api/gateway-clients/{id}/disconnect" }, ...PREVIEWS],
    flags: [PROFILE_FLAG, PREVIEW_FLAG, FINGERPRINT_FLAG, JSON_FLAG],
    mutates: true,
    json: "payload",
    details: ["ocx client disable is an alias; the older ocx integration client disable keeps its own output. Settings the user added or changed stay, and a file that cannot be judged safely is refused.", "Aside without --profile switches every profile; --preview and --plan-fingerprint need one profile.", SCOPE],
  },
  {
    command: ["integration", "client", "doctor"],
    usage: "ocx client doctor [<client>] [--profile <id>] [--retry] [--json]",
    summary: "Find clients that need attention and name the command for each.",
    routes: [...READS, ...PROFILE_LISTS, ...FILE_READS, ...RECOVERIES],
    flags: [PROFILE_FLAG, { name: "--retry", value: "boolean", summary: "Settle interrupted changes first. Starts no other change." }, JSON_FLAG],
    mutates: true,
    json: "envelope",
    details: [
      "Without --retry it only reads. JSON schema ocx.client-doctor/1: ok, recovered, failed, findings and unavailable.",
      "Exit 0 when nothing needs attention, 1 when something does or could not be read, 5 when the server refused a recovery.",
      "A settled change that did not take effect is reported with the command that repeats it, and is never repeated on its own.",
    ],
  },
  {
    command: ["integration", "client", "recover"],
    usage: "ocx client recover <client> [--profile <id>] [--json]",
    summary: "Settle one interrupted change, like Retry in the dashboard.",
    routes: RECOVERIES,
    flags: [PROFILE_FLAG, JSON_FLAG],
    mutates: true,
    json: "payload",
    details: ["Finishes or undoes what is on disk and starts no other change. resume names an operation that did not take effect and still needs a decision.", "Aside needs --profile. Clients without a managed file have nothing to recover."],
  },
  {
    command: ["integration", "client", "profiles"],
    usage: "ocx client profiles <aside|hermes> [--json]",
    summary: "List the profiles of Aside or Hermes with their state.",
    routes: PROFILE_LISTS,
    flags: [JSON_FLAG],
    mutates: false,
    json: "payload",
  },
];
