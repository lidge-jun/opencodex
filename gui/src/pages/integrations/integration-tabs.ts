/**
 * The Integrations tab strip and the set of tabs backed by a file client.
 *
 * A separate module rather than exports on Integrations.tsx, because a file that
 * exports both a component and constants breaks React fast refresh
 * (react/only-export-components). These need to be importable: they are the only
 * client lists in the GUI that neither tests/gui/integrations-invariants.test.ts
 * compares nor the compiler forces, so a client added everywhere else still gets
 * no tab and nothing fails. gui/tests/integrations-tab-coverage.test.ts stands in
 * that gap and reads them from here.
 */
import type { TKey } from "../../i18n/shared";
import type { FileIntegrationClientId } from "./FileIntegrationPage";

export type IntegrationTab =
  | "overview"
  | "keys"
  | "codex"
  | "orca"
  | "claude"
  | "claudeDesktop"
  | "grok"
  | "cursor"
  | "antigravity"
  | FileIntegrationClientId;

export interface TabDefinition {
  id: IntegrationTab;
  hash: string;
  labelKey: TKey;
}

export const TABS: readonly TabDefinition[] = [
  { id: "overview", hash: "integrations", labelKey: "integrations.tab.overview" },
  { id: "keys", hash: "integrations/keys", labelKey: "integrations.tab.keys" },
  { id: "codex", hash: "integrations/codex", labelKey: "integrations.tab.codex" },
  { id: "orca", hash: "integrations/orca", labelKey: "integrations.tab.orca" },
  // Claude keeps its own #claude/* hashes; Integrations maps that family onto this tab.
  { id: "claude", hash: "claude", labelKey: "nav.claude" },
  // Its own Connect tab; the hash is the one the Desktop sub-tab always had.
  { id: "claudeDesktop", hash: "claude/desktop", labelKey: "claudeDesktop.title" },
  { id: "grok", hash: "integrations/grok", labelKey: "integrations.tab.grok" },
  { id: "cursor", hash: "integrations/cursor", labelKey: "integrations.tab.cursor" },
  { id: "antigravity", hash: "integrations/antigravity", labelKey: "gatewayClients.tab" },
  { id: "opencode", hash: "integrations/opencode", labelKey: "integrations.tab.opencode" },
  { id: "pi", hash: "integrations/pi", labelKey: "integrations.tab.pi" },
  { id: "gentle-shell", hash: "integrations/gentle-shell", labelKey: "integrations.tab.gentleShell" },
  { id: "omp", hash: "integrations/omp", labelKey: "integrations.tab.omp" },
  { id: "hermes", hash: "integrations/hermes", labelKey: "integrations.tab.hermes" },
  { id: "openclaw", hash: "integrations/openclaw", labelKey: "integrations.tab.openclaw" },
  { id: "kimi", hash: "integrations/kimi", labelKey: "integrations.tab.kimi" },
  { id: "gajae", hash: "integrations/gajae", labelKey: "integrations.tab.gajae" },
  { id: "dsh", hash: "integrations/dsh", labelKey: "integrations.tab.dsh" },
  { id: "mcode", hash: "integrations/mcode", labelKey: "integrations.tab.mcode" },
  { id: "zcode", hash: "integrations/zcode", labelKey: "integrations.tab.zcode" },
  { id: "commandcode", hash: "integrations/commandcode", labelKey: "integrations.tab.commandcode" },
  { id: "prime", hash: "integrations/prime", labelKey: "integrations.tab.prime" },
  { id: "aside", hash: "integrations/aside", labelKey: "integrations.tab.aside" },
  { id: "raycast", hash: "integrations/raycast", labelKey: "integrations.tab.raycast" },
  { id: "omo", hash: "integrations/omo", labelKey: "integrations.tab.omo" },
  { id: "qoder", hash: "integrations/qoder", labelKey: "integrations.tab.qoder" },
  { id: "qoder-cn", hash: "integrations/qoder-cn", labelKey: "integrations.tab.qoderCn" },
  { id: "workbuddy", hash: "integrations/workbuddy", labelKey: "integrations.tab.workbuddy" },
  { id: "workbuddy-ai", hash: "integrations/workbuddy-ai", labelKey: "integrations.tab.workbuddyAi" },
  { id: "cline", hash: "integrations/cline", labelKey: "integrations.tab.cline" },
  { id: "kilo", hash: "integrations/kilo", labelKey: "integrations.tab.kilo" },
  { id: "droid", hash: "integrations/droid", labelKey: "integrations.tab.droid" },
  { id: "t3code", hash: "integrations/t3code", labelKey: "integrations.tab.t3code" },
  { id: "github-copilot-app", hash: "integrations/github-copilot-app", labelKey: "integrations.tab.githubCopilotApp" },
  { id: "github-copilot", hash: "integrations/github-copilot", labelKey: "integrations.tab.githubCopilot" },
  { id: "gemini-cli", hash: "integrations/gemini-cli", labelKey: "integrations.tab.geminiCli" },
] as const;

export const FILE_CLIENTS = new Set<FileIntegrationClientId>([
  "opencode",
  "pi",
  "gentle-shell",
  "omp",
  "hermes",
  "openclaw",
  "kimi",
  "gajae",
  "dsh",
  "mcode",
  "zcode",
  "commandcode",
  "prime",
  "aside",
  "raycast",
  "omo",
  "cline",
  "kilo",
  "droid",
  "qoder",
  "qoder-cn",
  "workbuddy",
  "workbuddy-ai",
  "t3code",
  "github-copilot-app",
  "github-copilot",
  "gemini-cli",
]);
