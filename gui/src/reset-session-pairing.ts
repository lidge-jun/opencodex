import { captureApiTarget } from "./api";
import type { ApiTarget } from "./api-targets";

/** How this browser can get a sign-in that may use resets, as the reset reads report it. */
export type ResetSessionPairing =
  | { state: "here" | "open" | "not-local"; origin: string }
  | { state: "unavailable" };

/**
 * A host name or address that can stand in a shell command. URL parsing keeps characters such as $
 * and backticks, so a printed host is checked here instead of trusting the parser.
 */
const PLAIN_HOST = /^(?:[a-z0-9._-]+|\[[0-9a-f:.]+\])$/;

/** Undefined for a proxy that does not report it, or for a value this build does not know. */
export function parseResetSessionPairing(body: unknown): ResetSessionPairing | undefined {
  const value = (body as { sessionPairing?: { state?: unknown; origin?: unknown } | null } | null)?.sessionPairing;
  if (!value || typeof value !== "object") return undefined;
  if (value.state === "unavailable") return { state: "unavailable" };
  if (value.state !== "here" && value.state !== "open" && value.state !== "not-local") return undefined;
  if (typeof value.origin !== "string") return undefined;
  try {
    const url = new URL(value.origin);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== value.origin
      || !PLAIN_HOST.test(url.hostname)) return undefined;
  } catch {
    return undefined;
  }
  return { state: value.state, origin: value.origin };
}

/** Whether this page belongs to a connected client, whose resets are spent on its hub. */
export function connectedToHub(): boolean {
  return captureApiTarget("shared").transport !== "same-origin";
}

/**
 * The target to pair on this very page, or null when the server expects another page. A dashboard
 * that manages a hub from its own address keeps that address, so the two origins may differ.
 */
export function inPagePairingTarget(origin: string): ApiTarget | null {
  if (window.location.origin !== origin) return null;
  const { apiBase, origin: serverOrigin, transport } = captureApiTarget("shared");
  return { id: "shared", baseUrl: apiBase, serverOrigin, bootstrapPath: apiBase + "/opencodex-session", transport };
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** An SSH forward that puts a loopback origin on the reader's own computer, or null for any other origin. */
export function sshForwardCommand(origin: string): string | null {
  const url = new URL(origin);
  if (!LOOPBACK_HOSTS.has(url.hostname)) return null;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  // The proxy may run on another host than the one that serves this page.
  const host = new URL(captureApiTarget("shared").origin).hostname;
  const server = LOOPBACK_HOSTS.has(host) || !PLAIN_HOST.test(host) ? "<server>" : host.replace(/^\[|\]$/g, "");
  // A proxy on ::1 does not answer on 127.0.0.1. The quotes keep zsh from reading [::1] as a file pattern.
  const forward = url.hostname === "[::1]" ? '"' + port + ":[::1]:" + port + '"' : port + ":127.0.0.1:" + port;
  return "ssh -L " + forward + " " + server;
}
