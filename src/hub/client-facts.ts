export const HUB_CLIENT_IDS = [
  "claude",
  "codex",
  "gemini-cli",
  "grok",
  "opencode",
  "openclaw",
  "hermes",
  "kimi",
] as const;

export type HubClientId = (typeof HUB_CLIENT_IDS)[number];
export type HubConfigFormat = "json" | "jsonc" | "json5" | "toml" | "yaml";
export type HubMcpTransport = "stdio" | "http" | "sse";
export type FactVerificationStatus = "verified" | "unverified";

export interface CapabilityFact {
  readonly status: FactVerificationStatus;
  readonly supported: boolean;
  readonly note?: string;
}

export interface PathCapabilityFact extends CapabilityFact {
  readonly pathHint?: string;
}

export interface HubMcpFacts {
  readonly format: HubConfigFormat;
  readonly configPathHint: string;
  readonly envOverrides: readonly string[];
  readonly containerPath: readonly string[];
  readonly envKey: "env" | "environment";
  readonly httpHeadersKey: "headers" | "http_headers";
  readonly commandIsArray: boolean;
  readonly transports: Readonly<Record<HubMcpTransport, CapabilityFact>>;
  readonly cwd: CapabilityFact;
  readonly enabledFlag: CapabilityFact;
}

export interface HubClientFacts {
  readonly id: HubClientId;
  readonly label: string;
  readonly mcp: HubMcpFacts;
  readonly skills: PathCapabilityFact;
  readonly globalPrompt: PathCapabilityFact;
}

function verified(supported: boolean, note?: string): CapabilityFact {
  return Object.freeze(note ? { status: "verified", supported, note } : { status: "verified", supported });
}

function unverified(note?: string): CapabilityFact {
  return Object.freeze(note ? { status: "unverified", supported: false, note } : { status: "unverified", supported: false });
}

function verifiedPath(pathHint: string, note?: string): PathCapabilityFact {
  return Object.freeze(
    note
      ? { status: "verified", supported: true, pathHint, note }
      : { status: "verified", supported: true, pathHint },
  );
}

function unverifiedPath(note?: string): PathCapabilityFact {
  return Object.freeze(note ? { status: "unverified", supported: false, note } : { status: "unverified", supported: false });
}

export const HUB_CLIENT_FACTS: Readonly<Record<HubClientId, HubClientFacts>> = Object.freeze({
  claude: Object.freeze({
    id: "claude",
    label: "Claude Code",
    mcp: Object.freeze({
      format: "json",
      configPathHint: "~/.claude.json",
      envOverrides: Object.freeze(["CLAUDE_CONFIG_DIR"]),
      containerPath: Object.freeze(["mcpServers"]),
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
      transports: Object.freeze({
        stdio: verified(true),
        http: verified(true),
        sse: verified(true),
      }),
      cwd: unverified("user-level .claude.json stdio cwd is not verified"),
      enabledFlag: verified(false, "disabled servers live in a separate list"),
    }),
    skills: verifiedPath("~/.claude/skills"),
    globalPrompt: verifiedPath("~/.claude/CLAUDE.md"),
  }),
  codex: Object.freeze({
    id: "codex",
    label: "Codex",
    mcp: Object.freeze({
      format: "toml",
      configPathHint: "~/.codex/config.toml",
      envOverrides: Object.freeze(["CODEX_HOME"]),
      containerPath: Object.freeze(["mcp_servers"]),
      envKey: "env",
      httpHeadersKey: "http_headers",
      commandIsArray: false,
      transports: Object.freeze({
        stdio: verified(true),
        http: verified(true, "streamable HTTP via url"),
        sse: verified(false, "Codex uses streamable HTTP url without a separate SSE mode"),
      }),
      cwd: verified(true),
      enabledFlag: verified(true),
    }),
    skills: verifiedPath("~/.codex/skills"),
    globalPrompt: verifiedPath("~/.codex/AGENTS.md"),
  }),
  "gemini-cli": Object.freeze({
    id: "gemini-cli",
    label: "Gemini CLI",
    mcp: Object.freeze({
      format: "json",
      configPathHint: "~/.gemini/settings.json",
      envOverrides: Object.freeze(["GEMINI_CLI_HOME"]),
      containerPath: Object.freeze(["mcpServers"]),
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
      transports: Object.freeze({
        stdio: verified(true),
        http: verified(true, "uses httpUrl"),
        sse: verified(true, "uses url"),
      }),
      cwd: verified(true),
      enabledFlag: unverified("entry-level enabled toggle is not verified"),
    }),
    skills: verifiedPath("~/.gemini/skills"),
    globalPrompt: verifiedPath("~/.gemini/GEMINI.md"),
  }),
  grok: Object.freeze({
    id: "grok",
    label: "Grok Build",
    mcp: Object.freeze({
      format: "toml",
      configPathHint: "~/.grok/config.toml",
      envOverrides: Object.freeze(["GROK_HOME"]),
      containerPath: Object.freeze(["mcp_servers"]),
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
      transports: Object.freeze({
        stdio: verified(true),
        http: verified(true),
        sse: verified(true, "uses transport = \"sse\""),
      }),
      cwd: verified(true),
      enabledFlag: verified(true),
    }),
    skills: verifiedPath("~/.grok/skills"),
    globalPrompt: unverifiedPath("global ~/.grok/AGENTS.md path is not verified"),
  }),
  opencode: Object.freeze({
    id: "opencode",
    label: "OpenCode",
    mcp: Object.freeze({
      format: "jsonc",
      configPathHint: "~/.config/opencode/opencode.json",
      envOverrides: Object.freeze(["XDG_CONFIG_HOME"]),
      containerPath: Object.freeze(["mcp"]),
      envKey: "environment",
      httpHeadersKey: "headers",
      commandIsArray: true,
      transports: Object.freeze({
        stdio: verified(true, "type: local with command array"),
        http: verified(true, "type: remote"),
        sse: verified(true, "unified under type: remote"),
      }),
      cwd: unverified("stdio cwd is not verified on v1 mcp.<name> entries"),
      enabledFlag: verified(true),
    }),
    skills: verifiedPath("~/.config/opencode/skills"),
    globalPrompt: verifiedPath("~/.config/opencode/AGENTS.md"),
  }),
  openclaw: Object.freeze({
    id: "openclaw",
    label: "OpenClaw",
    mcp: Object.freeze({
      format: "json5",
      configPathHint: "~/.openclaw/openclaw.json",
      envOverrides: Object.freeze([
        "OPENCLAW_CONFIG_PATH",
        "OPENCLAW_STATE_DIR",
        "OPENCLAW_PROFILE",
        "OPENCLAW_HOME",
      ]),
      containerPath: Object.freeze(["mcp", "servers"]),
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
      transports: Object.freeze({
        stdio: verified(true),
        http: verified(true, "requires transport: streamable-http"),
        sse: verified(true, "uses transport: sse"),
      }),
      cwd: verified(true),
      enabledFlag: verified(true),
    }),
    skills: verifiedPath("~/.openclaw/skills"),
    globalPrompt: unverifiedPath("prompts are agent-workspace scoped rather than one fixed global file"),
  }),
  hermes: Object.freeze({
    id: "hermes",
    label: "Hermes",
    mcp: Object.freeze({
      format: "yaml",
      configPathHint: "~/.hermes/config.yaml",
      envOverrides: Object.freeze(["HERMES_HOME"]),
      containerPath: Object.freeze(["mcp_servers"]),
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
      transports: Object.freeze({
        stdio: verified(true),
        http: verified(true),
        sse: verified(true),
      }),
      cwd: unverified("stdio cwd is not verified in Hermes config.yaml"),
      enabledFlag: unverified("entry-level enabled toggle is not verified"),
    }),
    skills: verifiedPath("~/.hermes/skills"),
    globalPrompt: verifiedPath("~/.hermes/SOUL.md"),
  }),
  kimi: Object.freeze({
    id: "kimi",
    label: "Kimi Code",
    mcp: Object.freeze({
      format: "json",
      configPathHint: "~/.kimi-code/mcp.json",
      envOverrides: Object.freeze(["KIMI_CODE_HOME"]),
      containerPath: Object.freeze(["mcpServers"]),
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
      transports: Object.freeze({
        stdio: verified(true),
        http: verified(true, "uses transport: http"),
        sse: verified(true, "uses transport: sse"),
      }),
      cwd: unverified("stdio cwd is not verified in Kimi mcp.json"),
      enabledFlag: unverified("entry-level enabled toggle is not verified"),
    }),
    skills: verifiedPath("~/.kimi-code/skills"),
    globalPrompt: unverifiedPath("global prompt file path is not verified"),
  }),
} satisfies Record<HubClientId, HubClientFacts>);

export function isHubCapabilitySupported(fact: CapabilityFact): boolean {
  return fact.status === "verified" && fact.supported;
}

export function getHubClientFacts(clientId: HubClientId): HubClientFacts {
  return HUB_CLIENT_FACTS[clientId];
}

export function supportsMcpTransport(clientId: HubClientId, transport: HubMcpTransport): boolean {
  return isHubCapabilitySupported(HUB_CLIENT_FACTS[clientId].mcp.transports[transport]);
}

export function listHubClientFacts(): readonly HubClientFacts[] {
  return HUB_CLIENT_IDS.map((id) => HUB_CLIENT_FACTS[id]);
}
