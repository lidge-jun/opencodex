/**
 * ocx link override: set or clear one ocx-child link's per-link Codex routing on this Home (PUT
 * /api/link/<id>/overrides, structure/remote-link.md "Per-link Codex routing"). It changes the Home's links.json only;
 * the Child applies it at its next ocx-child sync.
 */
import { CODEX_ROUTING_DIGEST_PATTERN } from "../link/codex-routing";
import type { LinkCliDeps } from "./link";
import { CliUsageError, printData, rejectArgs, takeJsonFlag, takeOption } from "./runtime-api";

type LinkRequest = <T>(path: string, init: RequestInit, deps: LinkCliDeps) => Promise<T>;

export const LINK_OVERRIDE_USAGE = [
  "  ocx link override --link-id <id> --codex-desktop-authless <on|off> [--json]",
];

const LINK_ID = /^lnk_[0-9a-f]{16}$/;

export interface LinkOverridePayload {
  linkId: string;
  overrides: { codexDesktopAuthless: boolean };
  codexRouting: { mode: "authless" | "default"; digest: string };
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function validateLinkOverride(value: unknown, linkId: string, authless: boolean): LinkOverridePayload {
  const invalid = () => new Error("invalid link API response: override");
  if (!isRecord(value) || !exactKeys(value, ["linkId", "overrides", "codexRouting"]) || value.linkId !== linkId) throw invalid();
  const { overrides, codexRouting } = value;
  if (!isRecord(overrides) || !exactKeys(overrides, ["codexDesktopAuthless"]) || overrides.codexDesktopAuthless !== authless) throw invalid();
  if (!isRecord(codexRouting) || !exactKeys(codexRouting, ["mode", "digest"]) || codexRouting.mode !== (authless ? "authless" : "default")
    || typeof codexRouting.digest !== "string" || !CODEX_ROUTING_DIGEST_PATTERN.test(codexRouting.digest)) throw invalid();
  return { linkId, overrides: { codexDesktopAuthless: authless }, codexRouting: { mode: authless ? "authless" : "default", digest: codexRouting.digest } };
}

export async function runLinkOverride(args: string[], deps: LinkCliDeps, linkRequest: LinkRequest, usage: string): Promise<void> {
  const linkId = takeOption(args, "--link-id");
  const value = takeOption(args, "--codex-desktop-authless");
  const wantsJson = takeJsonFlag(args);
  if (!linkId || !LINK_ID.test(linkId)) throw new CliUsageError("override requires a valid --link-id", usage);
  if (value !== "on" && value !== "off") throw new CliUsageError("--codex-desktop-authless must be on or off", usage);
  rejectArgs(args, usage);
  const authless = value === "on";
  const result = validateLinkOverride(await linkRequest<unknown>("/api/link/" + encodeURIComponent(linkId) + "/overrides", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ codexDesktopAuthless: authless }),
  }, deps), linkId, authless);
  printData(result, wantsJson, [
    "Link " + linkId + ": Codex routing " + result.codexRouting.mode + ".",
    "The Child applies it at its next sync (ocx-child sync on that machine, or ocx link sync for an SSH-planted Child); a running Codex picks it up when it restarts.",
  ]);
}

