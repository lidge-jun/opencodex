import type { Capability, CapabilityFlag } from "./capability-types";
import { CLIENT_CAPABILITIES } from "./capabilities-client";
import { INTEGRATION_CAPABILITIES } from "./capabilities-integrations";

/**
 * Help for the two spellings of the client commands. They share capability rows, but not every verb reads the same
 * sources or takes the same operands, so each spelling is described by its own grammar.
 */
const JSON_FLAG: CapabilityFlag = { name: "--json", value: "boolean", summary: "Emit the result as JSON." };
const PROFILE_FLAG: CapabilityFlag = { name: "--profile", value: "string", summary: "Aside account ID or Hermes profile name; no other client has profiles." };
const FINGERPRINT_FLAG: CapabilityFlag = { name: "--plan-fingerprint", value: "string", summary: "Token of a matching preview; the change is refused when the preview went stale." };

function olderRow(...verb: string[]): Capability {
  const path = ["integration", "client", ...verb].join(" ");
  const row = INTEGRATION_CAPABILITIES.find(capability => capability.command.join(" ") === path);
  if (!row) throw new Error(`No capability row for ${path}`);
  return row;
}

type Grammar = Required<Pick<Capability, "usage" | "summary" | "flags" | "details">>;
const describe = (verb: string[], grammar: Grammar): Capability => ({ ...olderRow(...verb), ...grammar, command: ["client", ...verb] });

/** What `ocx client <verb>` accepts and prints. */
export const CLIENT_HELP: readonly Capability[] = [
  ...CLIENT_CAPABILITIES.map(capability => ({ ...capability, command: capability.command.slice(1) })),
  describe(["status"], {
    usage: "ocx client status [<client>] [--profile <id>] [--json]",
    summary: "Read one client in full, or list every client when none is named.",
    flags: [PROFILE_FLAG, JSON_FLAG],
    details: [
      "show is an alias. Without a client the output is that of ocx client list, with JSON schema ocx.clients/1.",
      "With a client, --json prints what the management API sent for it. aside without --profile prints its profiles.",
    ],
  }),
  describe(["history"], {
    usage: "ocx client history [<client>] [--profile <id>] [--json]",
    summary: "Read the changes that can be rolled back.",
    flags: [PROFILE_FLAG, JSON_FLAG],
    details: ["journal is an alias. Only clients with a managed file have a history. Expired snapshots stay listed as expired."],
  }),
  describe(["history", "remove"], {
    usage: "ocx client history remove --op <opId> --yes [--client aside [--profile <id>] | --client hermes --profile <name>] [--json]",
    summary: "Remove one history entry and its snapshot.",
    flags: [
      { name: "--op", value: "string", required: true, summary: "Operation ID from ocx client history." },
      { name: "--yes", value: "boolean", required: true, summary: "Confirm that this change can no longer be rolled back." },
      { name: "--client", value: "string", summary: "aside or hermes. Without it the entry is one of the other clients." },
      { name: "--profile", value: "string", summary: "Hermes profile name, required with --client hermes, or an Aside account ID." },
      JSON_FLAG,
    ],
    details: ["--client aside without --profile looks in the history of every Aside profile.", "--json prints what the management API sent."],
  }),
  describe(["restore"], {
    usage: "ocx client restore --op <opId> [--client <aside|hermes> --profile <id>] [--confirm-drift] [--preview | --plan-fingerprint <token>] [--json]",
    summary: "Put a client's file back as it was before one change.",
    flags: [
      { name: "--op", value: "string", required: true, summary: "Operation ID from ocx client history." },
      { name: "--client", value: "string", summary: "aside or hermes, together with --profile." },
      PROFILE_FLAG,
      { name: "--confirm-drift", value: "boolean", summary: "Also replace edits made after the snapshot. Without it they are refused." },
      { name: "--preview", value: "boolean", summary: "Show the change without making it." },
      FINGERPRINT_FLAG, JSON_FLAG,
    ],
    details: ["A refusal because of later edits is never retried on its own."],
  }),
  describe(["preview"], {
    usage: "ocx client preview <client> --operation <apply|overwrite|disable> [--profile <id>] [--json]",
    summary: "Show what a change would do to a client's file without making it.",
    flags: [
      { name: "--operation", value: "string", required: true, summary: "apply, overwrite or disable." },
      PROFILE_FLAG, JSON_FLAG,
    ],
    details: ["Clients with a managed file only. Aside needs --profile. on --preview and off --preview are the shorter spellings."],
  }),
  describe(["sync"], {
    usage: "ocx client sync aside [--json]",
    summary: "Refresh every Aside profile that is switched on.",
    flags: [JSON_FLAG],
    details: [
      "--json prints what the management API sent. The older ocx integration client sync --client aside prints its own validated task result.",
      "Exits 1 when a profile failed.",
    ],
  }),
];

/** The older list is its status command, so its help must not describe the list of `ocx client`. */
const OLDER_LIST: Capability = {
  ...olderRow("status"),
  command: ["integration", "client", "list"],
  usage: "ocx integration client list [--client <id>] [--profile <id>] [--json]",
  details: [
    "An alias of ocx integration client status. It covers only clients with a managed file.",
    "ocx client list covers every client and has its own JSON schema.",
  ],
};

export const describeOlderSpelling = (capability: Capability): Capability =>
  capability.command.join(" ") === "integration client list" ? OLDER_LIST : capability;

const VERB_ALIASES: Readonly<Record<string, string>> = { show: "status", enable: "on", disable: "off", journal: "history" };
/** Help-only: the handler resolves the same aliases itself. */
export const canonicalClientVerb = (verb: string): string => Object.hasOwn(VERB_ALIASES, verb) ? VERB_ALIASES[verb]! : verb;
