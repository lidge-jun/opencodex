import type { OcxConfig } from "../../types";
import { resolveAlias } from "../alias";
import { isUnresolvedDesktop3pAlias, resolveDesktop3pAlias } from "../desktop-3p";
import type { ClaudeFirstPartyDesired } from "../first-party-settings";

export type InterceptClient = "desktop" | "cli" | "unknown";
export const DESKTOP_ENTRYPOINTS = ["claude-desktop", "claude-desktop-3p", "local-agent"] as const;

export interface InterceptRouteOptions {
  /**
   * Route desktop-entrypoint Claude Code requests (`claude-desktop`, `claude-desktop-3p`,
   * `local-agent`) through the router when `desired.cli` is enabled even if `desired.desktop`
   * is false. Used on headless Linux SSH targets where Claude Desktop runs on another machine
   * and spawns remote `claude` with `CLAUDE_CODE_ENTRYPOINT=claude-desktop`.
   */
  routeRemoteDesktopAsCli?: boolean;
}

export function interceptEntrypoint(userAgent: string | null): string | null {
  return userAgent?.match(/^claude-cli\/[^\s()]+ \(external, ([A-Za-z0-9._-]+)(?:, [^,()]+)*\)$/)?.[1] ?? null;
}

export function classifyInterceptClient(userAgent: string | null): InterceptClient {
  const entrypoint = interceptEntrypoint(userAgent);
  if (entrypoint === null) return "unknown";
  return (DESKTOP_ENTRYPOINTS as readonly string[]).includes(entrypoint) ? "desktop" : "cli";
}

/** True on Linux hosts without an active X11 or Wayland desktop display environment. */
export function isHeadlessLinuxHost(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return platform === "linux" && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim();
}

/**
 * Whether desktop-entrypoint Claude Code requests should follow CLI first-party intent.
 * Explicit `claudeCode.intercept.routeRemoteDesktopAsCli` wins; when unset, headless Linux
 * hosts default to true so SSH-spawned Claude Desktop sessions do not leak to `api.anthropic.com`.
 */
export function shouldRouteRemoteDesktopAsCli(
  config: Pick<OcxConfig, "claudeCode">,
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const explicit = config.claudeCode?.intercept?.routeRemoteDesktopAsCli;
  if (typeof explicit === "boolean") return explicit;
  return isHeadlessLinuxHost(platform, env);
}

/**
 * True when `model` is an explicit OpenCodex alias or provider-qualified route that real
 * `api.anthropic.com` can never serve (e.g. `ocx-claude-*`, `claude-ocx-*`, `provider/model`,
 * or a Desktop 3P synthetic alias). Native Anthropic ids like `claude-sonnet-4-6` return false.
 */
export function isExplicitRoutedAliasModel(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const trimmed = model.trim();
  if (!trimmed) return false;
  const stripped = trimmed.replace(/\[1m\]$/i, "");
  const base = stripped.endsWith("--fast") ? stripped.slice(0, -"--fast".length) : stripped;
  if (!base) return false;
  if (resolveAlias(base) !== null) return true;
  if (resolveDesktop3pAlias(base) !== null) return true;
  if (isUnresolvedDesktop3pAlias(base)) return true;
  return base.includes("/");
}

export function interceptRouteFor(
  client: InterceptClient,
  desired: ClaudeFirstPartyDesired,
  options?: InterceptRouteOptions,
): "router" | "relay-native" {
  if (client === "unknown") return "relay-native";
  if (desired[client]) return "router";
  if (client === "desktop" && options?.routeRemoteDesktopAsCli === true && desired.cli) return "router";
  return "relay-native";
}
