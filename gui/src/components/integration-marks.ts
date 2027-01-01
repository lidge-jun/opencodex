import { CLIENT_MARKS, MONOCHROME_CLIENT_MARKS, type ExportClientId } from "./apikeys-workspace/client-config-clients";
import type { OverviewClientId } from "../pages/integrations/overview-clients";

const NATIVE_MARKS: Record<Exclude<OverviewClientId, ExportClientId>, string> = {
  codex: "/provider-icons/openai.svg",
  claude: "/provider-icons/claude-color.svg",
  claudeDesktop: "/provider-icons/claude-color.svg",
  grok: "/provider-icons/grok.svg",
  // Two-ink brand artwork, drawn as an image (never masked).
  cursor: "/provider-icons/cursor-color.svg",
};

export const INTEGRATION_MARKS: Record<OverviewClientId | "antigravity" | "orca", string | null> = {
  ...NATIVE_MARKS,
  // Orca uses the Codex route and has no separate file toggle.
  orca: "/provider-icons/orca.svg",
  opencode: CLIENT_MARKS.opencode ?? null,
  pi: CLIENT_MARKS.pi ?? null,
  // No verified square Gentle Shell asset: use its own monogram, not Pi's mark.
  "gentle-shell": null,
  omp: CLIENT_MARKS.omp ?? null,
  hermes: CLIENT_MARKS.hermes ?? null,
  openclaw: CLIENT_MARKS.openclaw ?? null,
  kimi: CLIENT_MARKS.kimi ?? null,
  gajae: CLIENT_MARKS.gajae ?? null,
  dsh: CLIENT_MARKS.dsh ?? null,
  "dsh-tui": CLIENT_MARKS["dsh-tui"] ?? null,
  mcode: CLIENT_MARKS.mcode ?? null,
  zcode: CLIENT_MARKS.zcode ?? null,
  prime: CLIENT_MARKS.prime ?? null,
  aside: CLIENT_MARKS.aside ?? null,
  raycast: CLIENT_MARKS.raycast ?? null,
  omo: CLIENT_MARKS.omo ?? null,
  cline: CLIENT_MARKS.cline ?? null,
  commandcode: CLIENT_MARKS.commandcode ?? null,
  kilo: CLIENT_MARKS.kilo ?? null,
  droid: CLIENT_MARKS.droid ?? null,
  qoder: CLIENT_MARKS.qoder ?? null,
  "qoder-cn": CLIENT_MARKS["qoder-cn"] ?? null,
  workbuddy: null,
  "workbuddy-ai": null,
  t3code: CLIENT_MARKS.t3code ?? null,
  "github-copilot-app": CLIENT_MARKS["github-copilot-app"] ?? null,
  "github-copilot": CLIENT_MARKS["github-copilot"] ?? null,
  "gemini-cli": CLIENT_MARKS["gemini-cli"] ?? null,
  // The Antigravity tab is a gateway-client switch, not an overview row.
  antigravity: "/provider-icons/antigravity-color.svg",
};

const MASKED_NATIVE_MARKS: readonly string[] = [NATIVE_MARKS.grok, "/provider-icons/orca.svg"];

export const MASKED_MARKS: ReadonlySet<string> = new Set([
  ...[...MONOCHROME_CLIENT_MARKS].map(clientId => CLIENT_MARKS[clientId]).filter((src): src is string => src !== undefined),
  ...MASKED_NATIVE_MARKS,
]);

/** The mark for a row, or null when it has none. */
export function markFor(clientId: OverviewClientId): string | null {
  return INTEGRATION_MARKS[clientId];
}
