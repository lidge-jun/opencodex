/**
 * First-party client fingerprints. These constants mirror the headers the real Claude Code CLI and
 * Antigravity CLI send, so the proxy's request fingerprint matches the credential.
 */
import { createHash } from "node:crypto";
import {
  CLAUDE_CLI_RUNTIME_VERSION,
  CLAUDE_CLI_SDK_PACKAGE_VERSION,
} from "../providers/claude-cli-identity";

export function stainlessOsName(platform: string = process.platform): string {
  switch (platform.toLowerCase()) {
    case "darwin":
      return "MacOS";
    case "linux":
      return "Linux";
    case "win32":
      return "Windows";
    case "freebsd":
      return "FreeBSD";
    case "openbsd":
      return "OpenBSD";
    default:
      return platform ? `Other:${platform}` : "Unknown";
  }
}

export function stainlessArchName(arch: string = process.arch): string {
  if (arch === "x64" || arch === "x86_64") return "x64";
  if (arch === "arm64" || arch === "aarch64") return "arm64";
  if (arch === "arm") return "arm";
  if (arch === "ia32" || arch === "x32") return "x32";
  return arch ? `other:${arch}` : "unknown";
}

// ── Claude Code CLI (matches Claude Code 2.1.321 / @anthropic-ai/sdk 0.128.0) ──
export const CLAUDE_CODE_HEADERS: Record<string, string> = {
  "X-App": "cli",
  "anthropic-dangerous-direct-browser-access": "true",
  "X-Stainless-Retry-Count": "0",
  "X-Stainless-Runtime": "node",
  "X-Stainless-Lang": "js",
  "X-Stainless-Timeout": "600",
  "X-Stainless-Arch": stainlessArchName(),
  "X-Stainless-OS": stainlessOsName(),
  "X-Stainless-Package-Version": CLAUDE_CLI_SDK_PACKAGE_VERSION,
  "X-Stainless-Runtime-Version": CLAUDE_CLI_RUNTIME_VERSION,
};

/**
 * Stable per-credential session id, matching Claude Code's `X-Claude-Code-Session-Id`. The token
 * itself never leaves this function (only its hash drives the id).
 */
export function claudeCodeSessionId(token: string | undefined, sessionKey?: string | null): string {
  const seed = token && token.length > 0 ? token : "opencodex-anon";
  const conv = typeof sessionKey === "string" ? sessionKey.trim() : "";
  const input = conv ? `claude-code-session:${seed}:conv:${conv}` : `claude-code-session:${seed}`;
  const h = createHash("sha256").update(input, "utf8").digest("hex");
  // Shape the hash into a v4-looking UUID (version nibble 4, variant nibble 8-b).
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ── Antigravity IDE ──
/** Pinned fallback Antigravity IDE language-server version (matches the bundled LS 2.5.5). */
export const ANTIGRAVITY_IDE_VERSION = "2.5.5";
const ANTIGRAVITY_IDE_CLIENT_NAME = "aidev_client";
const ANTIGRAVITY_IDE_PLATFORM = "windows/amd64";

/**
 * Real Antigravity IDE User-Agent format, decompiled from 2.5.5 Go LS (`setHeaders` @ `0x1018fbe00`):
 * `antigravity/ide/${version} (os_type=${osType}; arch=${arch}; aidev_client; auth_method=oauth)`
 */
export function antigravityUserAgent(version = ANTIGRAVITY_IDE_VERSION, authMethod = "oauth"): string {
  const ov = process.env.GOOGLE_ANTIGRAVITY_USER_AGENT?.trim();
  if (ov) return ov;
  const [osType, arch] = ANTIGRAVITY_IDE_PLATFORM.split("/");
  return `antigravity/ide/${version} (os_type=${osType}; arch=${arch}; ${ANTIGRAVITY_IDE_CLIENT_NAME}; auth_method=${authMethod})`;
}

// ── Antigravity CLI ──
/** Antigravity CLI version whose User-Agent CCA was verified to serve Gemini 4 Argon to. */
export const ANTIGRAVITY_CLI_VERSION = "1.3.4";
const ANTIGRAVITY_CLI_PLATFORM = "darwin/arm64";

/**
 * Antigravity CLI User-Agent: `antigravity/cli/${version} (os_type=${osType}; arch=${arch};
 * aidev_client; auth_method=oauth)`.
 */
export function antigravityCliUserAgent(version = ANTIGRAVITY_CLI_VERSION, authMethod = "oauth"): string {
  const [osType, arch] = ANTIGRAVITY_CLI_PLATFORM.split("/");
  return `antigravity/cli/${version} (os_type=${osType}; arch=${arch}; ${ANTIGRAVITY_IDE_CLIENT_NAME}; auth_method=${authMethod})`;
}
