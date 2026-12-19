/**
 * Per-link Codex routing for ocx-child links (structure/remote-link.md, "Per-link Codex routing").
 *
 * A Home keeps its own Codex routing. One ocx-child link can instead run its Codex without a ChatGPT login: an
 * override on that link record (links.json) makes the Home answer this document to that link alone, and the Child
 * applies it to its own config.toml at its next sync. Nothing here reads or writes the Home's config, its Codex
 * config.toml or its HomeCodexSettingsDocument; the routing document and its digest are separate from the v1
 * settings document and appliedCodexSettingsDigest, which stay byte-identical.
 *
 * Free of import-time side effects; store.ts validates the override shape through parseLinkOverrides.
 */
import { createHash } from "node:crypto";

export const CODEX_ROUTING_VERSION = 1;
export const CODEX_ROUTING_PROVIDER = "opencodex";
export type CodexRoutingMode = "authless" | "default";

export interface CodexRoutingDocument {
  version: typeof CODEX_ROUTING_VERSION;
  mode: CodexRoutingMode;
  provider: typeof CODEX_ROUTING_PROVIDER;
}

/** What links.json may hold for one link. Only a true override is stored; false or {} is the absence of one. */
export interface LinkOverrides {
  codexDesktopAuthless?: true;
}

/** 64 lowercase hex digits: the only form a routing digest takes on the wire. */
export const CODEX_ROUTING_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * The overrides object exactly as links.json or a request body holds it, normalized: undefined when nothing is
 * overridden, null when the value is invalid (an unknown key, a non-boolean).
 */
export function parseLinkOverrides(value: unknown): LinkOverrides | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  for (const key of Object.keys(value)) if (key !== "codexDesktopAuthless") return null;
  const authless = value.codexDesktopAuthless;
  if (authless !== undefined && typeof authless !== "boolean") return null;
  return authless === true ? { codexDesktopAuthless: true } : undefined;
}

export function codexRoutingMode(overrides: LinkOverrides | undefined): CodexRoutingMode {
  return overrides?.codexDesktopAuthless === true ? "authless" : "default";
}

export function codexRoutingDocument(mode: CodexRoutingMode): CodexRoutingDocument {
  return { version: CODEX_ROUTING_VERSION, mode, provider: CODEX_ROUTING_PROVIDER };
}

/** The document the Home answers one link: its own override, nothing the caller names. */
export function projectLinkCodexRouting(record: { overrides?: LinkOverrides }): CodexRoutingDocument {
  return codexRoutingDocument(codexRoutingMode(record.overrides));
}

/** Strict: exactly version, mode and provider, with the only values this version knows. */
export function parseCodexRoutingDocument(value: unknown): CodexRoutingDocument | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !["version", "mode", "provider"].every(key => Object.hasOwn(value, key))) return null;
  if (value.version !== CODEX_ROUTING_VERSION || value.provider !== CODEX_ROUTING_PROVIDER) return null;
  if (value.mode !== "authless" && value.mode !== "default") return null;
  return codexRoutingDocument(value.mode);
}

/**
 * The exact bytes {@link codexRoutingDigest} hashes: compact UTF-8 JSON in this fixed key order,
 * {"version":1,"mode":<mode>,"provider":"opencodex"}. ocx-child (native/ocx-child/src/codex_settings.rs) computes
 * the same bytes; both sides pin the two golden digests.
 */
export function codexRoutingDigestPayload(document: CodexRoutingDocument): string {
  return JSON.stringify({ version: CODEX_ROUTING_VERSION, mode: document.mode, provider: CODEX_ROUTING_PROVIDER });
}

/** appliedCodexRoutingDigest: lowercase hex SHA-256 of {@link codexRoutingDigestPayload}. */
export function codexRoutingDigest(document: CodexRoutingDocument): string {
  return createHash("sha256").update(codexRoutingDigestPayload(document), "utf8").digest("hex");
}

