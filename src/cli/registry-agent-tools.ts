import type { CliCommandEntry } from "./registry";

export const AGENT_TOOL_COMMANDS: CliCommandEntry[] = [
  {
    name: "agy-task",
    usage: "ocx agy-task <status|enable|disable|config|run|mcp> [options]",
    summary: "Explicitly delegate complete local development tasks to the official Antigravity CLI (`agy acp --sandbox`).",
    details: [
      "Opt-in and local-only; disabled by default and separate from the `antigravity-acp` model-routing provider.",
      "enable/disable/config refuse agent-driven runs (agent_consent_required).",
    ],
  },
  {
    name: "colab",
    usage: "ocx colab [status|setup|accounts|use|agents|connect|disconnect|stop|mcp] [options]",
    summary: "Use Google Colab from your coding agents: sign-in status, plan and hardware, agent access and connected clients.",
    details: [
      "status [--json]   Show the Google client in use (imported, built in or none), the signed-in account, the Colab plan and the hardware the account may use.",
      "setup [--json]    Print the steps that create a Google client, or say that none is needed.",
      "setup <client-json-path> [--json]   Import your own client, which is then used before a built-in one. Only its ID and secret are kept, in colab.json in the OpenCodex home. Never paste the file into a chat.",
      "setup --remove [--json]   Forget the imported client. Changing or removing it needs a sign-out first.",
      "accounts [--json]   List the saved Google accounts with a number, the plan if it is known, and the one in use.",
      "use [<number>|<alias>|<part of the address>] [--json]   Use another saved account, at once and without a browser. In a terminal it shows the list and asks when no account is given. Only you switch: an agent-driven run is refused (agent_consent_required), and nothing switches by itself.",
      "agents [on|off] [--json]   Show or change whether agents may use Colab, and list the coding clients. Access is off by default. Only the user may enable it with ocx colab agents on or in the dashboard. Signing in preserves the saved setting.",
      "connect [<client>...] [--root <folder>]... [--json]   Add the Colab tools to codex, claude, opencode, cline, qoder, qoder-cn, workbuddy, workbuddy-ai or commandcode; without a name, to every client found. Local files are read and written only in the client's project folder, or in the folders given with --root.",
      "disconnect [<client>...] [--json]   Remove exactly the entry that connect wrote; without a name, from every connected client.",
      "stop [<runtime>] [--json]   Stop one runtime, or all of them. Only runtimes that OpenCodex created; your own notebooks are never touched.",
      "mcp [--root <folder>]...   Serve the tools over stdio. The clients start this themselves.",
      "Sign in with: ocx login google-colab. Signing in with another account saves it and leaves the one in use as it is. Sign out of the account in use with: ocx logout google-colab.",
    ],
  },
];
