import { captureApiTarget } from "./api";
import { standaloneApiTargets, type ApiTarget } from "./api-targets";

/** How this browser can get a sign-in that may use resets, as the reset reads report it. */
export type ResetSessionPairing =
  | { state: "here" | "open" | "not-local"; origin: string }
  | { state: "unavailable" };

/** Undefined for a proxy that does not report it, or for a value this build does not know. */
export function parseResetSessionPairing(body: unknown): ResetSessionPairing | undefined {
  const value = (body as { sessionPairing?: { state?: unknown; origin?: unknown } | null } | null)?.sessionPairing;
  if (!value || typeof value !== "object") return undefined;
  if (value.state === "unavailable") return { state: "unavailable" };
  if (value.state !== "here" && value.state !== "open" && value.state !== "not-local") return undefined;
  if (typeof value.origin !== "string") return undefined;
  try {
    const url = new URL(value.origin);
    // The origin is printed inside a shell command. URL parsing keeps characters such as $ and ` in a
    // host name, so the host is limited to names and addresses.
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== value.origin
      || !/^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/.test(url.hostname)) return undefined;
  } catch {
    return undefined;
  }
  return { state: value.state, origin: value.origin };
}

/** The target to pair on this very page, or null when the page and the server differ. */
export function inPagePairingTarget(origin: string): ApiTarget | null {
  const capture = captureApiTarget("shared");
  return capture.transport === "same-origin" && capture.origin === origin && window.location.origin === origin
    ? standaloneApiTargets(capture.apiBase).shared
    : null;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** An SSH forward that puts a loopback origin on the reader's own computer, or null for any other origin. */
export function sshForwardCommand(origin: string): string | null {
  const url = new URL(origin);
  if (!LOOPBACK_HOSTS.has(url.hostname)) return null;
  const port = url.port || "80";
  const page = window.location.hostname;
  const server = LOOPBACK_HOSTS.has(page) ? "<server>" : page.replace(/^\[|\]$/g, "");
  return "ssh -L " + port + ":127.0.0.1:" + port + " " + server;
}
