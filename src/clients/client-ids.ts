/** Shared, dependency-free export client roster for runtime types and CLI discovery. */
export const EXPORT_CLIENT_IDS = [
  "qoder", "qoder-cn", "workbuddy", "workbuddy-ai", "opencode", "pi", "omp", "hermes",
  "openclaw", "kimi", "gajae", "dsh", "dsh-tui", "mcode", "zcode", "commandcode", "prime", "aside",
  "raycast", "omo", "cline", "kilo", "droid", "gentle-shell", "t3code", "github-copilot-app", "github-copilot",
  "gemini-cli",
] as const;
export type ExportClientId = (typeof EXPORT_CLIENT_IDS)[number];

// Membership and order are part of the v1 wire contract, not the local export registry.
export const ROUTE_CLIENT_IDS = [
  "codex", "claude", "claude-desktop", "grok", "qoder", "qoder-cn", "workbuddy",
  "workbuddy-ai", "opencode", "pi", "omp", "hermes", "openclaw", "kimi", "gajae",
  "dsh", "mcode", "zcode", "commandcode", "prime", "aside", "raycast", "omo",
  "cline", "kilo", "droid", "gentle-shell", "t3code",
] as const;
export type RouteClientId = (typeof ROUTE_CLIENT_IDS)[number];
