// Hand-synced with EXPORT_CLIENT_IDS in src/clients/config-export.ts (importing backend code pulls node:os/node:path into Vite).
export const CLIENTS = ["qoder", "qoder-cn", "workbuddy", "workbuddy-ai", "opencode", "pi", "omp", "hermes", "openclaw", "kimi", "gajae", "dsh", "dsh-tui", "mcode", "zcode", "commandcode", "prime", "aside", "raycast", "omo", "cline", "kilo", "droid", "gentle-shell", "t3code", "github-copilot-app", "github-copilot", "gemini-cli"] as const;
export type ExportClientId = (typeof CLIENTS)[number];

export const CLIENT_LABEL_KEYS = {
  qoder: "api.clientConfig.clientQoder",
  "qoder-cn": "integrations.tab.qoderCn",
  "workbuddy": "integrations.tab.workbuddy",
  "workbuddy-ai": "integrations.tab.workbuddyAi",
  opencode: "api.clientConfig.clientOpencode",
  pi: "api.clientConfig.clientPi",
  "gentle-shell": "integrations.tab.gentleShell",
  omp: "api.clientConfig.clientOmp",
  hermes: "api.clientConfig.clientHermes",
  openclaw: "api.clientConfig.clientOpenclaw",
  kimi: "api.clientConfig.clientKimi",
  gajae: "api.clientConfig.clientGajae",
  dsh: "api.clientConfig.clientDsh",
  "dsh-tui": "integrations.tab.dshTui",
  mcode: "api.clientConfig.clientMcode",
  zcode: "api.clientConfig.clientZcode",
  commandcode: "api.clientConfig.clientCommandCode",
  prime: "api.clientConfig.clientPrime",
  aside: "api.clientConfig.clientAside",
  raycast: "api.clientConfig.clientRaycast",
  omo: "api.clientConfig.clientOmo",
  cline: "api.clientConfig.clientCline",
  kilo: "api.clientConfig.clientKilo",
  droid: "api.clientConfig.clientDroid",
  t3code: "api.clientConfig.clientT3code",
  "github-copilot-app": "integrations.tab.githubCopilotApp",
  "github-copilot": "api.clientConfig.clientGithubCopilot",
  "gemini-cli": "integrations.tab.geminiCli",
} as const;

export const CLIENT_MARKS: Partial<Record<ExportClientId, string>> = {
  qoder: "/provider-icons/qoder.svg",
  "qoder-cn": "/provider-icons/qoder.svg",
  opencode: "/provider-icons/opencode.svg",
  pi: "/provider-icons/pi.svg",
  omp: "/provider-icons/oh-my-pi.svg",
  hermes: "/provider-icons/hermes-agent.svg",
  openclaw: "/provider-icons/openclaw.svg",
  kimi: "/provider-icons/kimi-color.svg",
  gajae: "/provider-icons/gajae-code.svg",
  dsh: "/provider-icons/deepseek-harness.svg",
  "dsh-tui": "/provider-icons/deepseek-harness.svg",
  mcode: "/provider-icons/minimax.svg",
  zcode: "/provider-icons/zcode.svg",
  prime: "/provider-icons/prime-agent.svg",
  aside: "/provider-icons/aside.svg",
  // Raycast red (#FF6363) is the brand, so like `dsh` it stays an image.
  raycast: "/provider-icons/raycast.svg",
  // Two inks: an #F4F4F4 plate carrying an #041617 face. Masking reads alpha,
  // so it would paint the plate and throw the face away — see the README.
  omo: "/provider-icons/omo.svg",
  cline: "/provider-icons/cline-color.svg",
  commandcode: "/provider-icons/commandcode-color.svg",
  kilo: "/provider-icons/kilo.svg",
  droid: "/provider-icons/factory-droid.svg",
  // A black plate carrying a white "T3": the plated case `omo` and `qoder` set, so it
  // stays an image — masking would paint the plate and discard the glyph.
  t3code: "/provider-icons/t3code.svg",
  "github-copilot-app": "/provider-icons/github-copilot-color.svg",
  // GitHub's copilot octicon, one ink, so it is masked like `prime` and `hermes`.
  "github-copilot": "/provider-icons/github-copilot.svg",
  // Google ships the CLI under the Gemini name and mark, the one the Gemini provider shows.
  "gemini-cli": "/provider-icons/gemini-color.svg",
};

export const MONOCHROME_CLIENT_MARKS: ReadonlySet<ExportClientId> = new Set<ExportClientId>([
  "opencode",
  "kimi",
  "prime",
  "aside",
  "hermes",
  "github-copilot-app",
  "github-copilot",
]);

/** The `/api/client-config` 200 envelope, read off the route rather than a design doc. */
export interface ClientConfigEnvelope {
  client: ExportClientId;
  /** Download filename. Server-owned: the GUI must never name the file itself. */
  filename: string;
  destination: string;
  apiKeyEnv: string;
  exportHint: string;
  modelCount: number;
  modelsWithoutLimits: number;
  format: string;
  mediaType: string;
  text: string;
  config: unknown;
}
