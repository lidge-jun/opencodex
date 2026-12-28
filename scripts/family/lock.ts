/**
 * native/goat2/family.lock: which commit of https://github.com/goat-si/goat the verbatim crates come from,
 * the Git object IDs of everything taken from it, and the local patches that have not reached it yet.
 *
 * native/goat2 has the folder layout of that repository, so a patch applies to both without changes.
 */
import { createHash } from "node:crypto";

export const FAMILY_DIR = "native/goat2";
export const LOCK_FILE = "family.lock";
export const CARGO_TOML = "Cargo.toml";
export const CARGO_LOCK = "Cargo.lock";
export const PROVENANCE = "PROVENANCE.md";
export const PROVENANCE_SOURCE = "docs/PROVENANCE.md";
export const PRIVACY_ALLOW = "privacy-allow.json";
export const PATCH_DIR = "patches";
export const PATCH_KEEP = "patches/.gitkeep";
export const LICENSE = "LICENSE";
export const NOTICE = "NOTICE";
export const LICENSES_DIR = "LICENSES";
export const REPOSITORY = "https://github.com/goat-si/goat";
export const BRANCH = "goat2";

/** An expected failure. The command line prints the message without a stack. */
export class FamilyError extends Error {}

export type Toml = string | number | boolean | Toml[] | { [key: string]: Toml };
export type TomlTable = { [key: string]: Toml };
export interface Pinned { path: string; sha: string }
export interface Pending {
  /** File name in patches/. The numbers in front give the order. */
  patch: string;
  sha256: string;
  title: string;
  /** The newest stable OpenCodex release when the patch was written, for example 2.100.38. */
  since: string;
}
/** The part of the upstream workspace manifest that the imported crates inherit from. */
export interface WorkspaceSettings { resolver: string; package: TomlTable; dependencies: TomlTable; lints: TomlTable }
export interface FamilyLock {
  format: 1;
  upstream: { repository: string; branch: string; commit: string };
  /** Whole folders, normally crates, by tree ID. */
  trees: Pinned[];
  /** Single files, by blob ID. */
  files: Pinned[];
  /** Files made here from upstream files, by the blob ID they have here. */
  local: Pinned[];
  provenance: Pinned;
  workspace: WorkspaceSettings;
  pending: Pending[];
}

export const isTable = (value: unknown): value is TomlTable =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
export const byPath = (a: { path: string }, b: { path: string }): number => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
export const isWithin = (path: string, dir: string): boolean => path === dir || path.startsWith(dir + "/");

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Plain relative paths only: these names reach git and the file system. */
export const isPlainPath = (path: string): boolean =>
  /^[A-Za-z0-9_][A-Za-z0-9_@+.-]*(?:\/[A-Za-z0-9_.@+-]+)*$/.test(path) && !path.split("/").some(part => part === "." || part === "..");
export const PATCH_NAME = /^\d{4}-[a-z0-9][a-z0-9-]*\.patch$/;
export const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const key = (name: string): string => /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
export function tomlValue(value: Toml): string {
  if (typeof value === "string") return JSON.stringify(value).replace(/\u007f/g, "\\u007f");
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return "[" + value.map(tomlValue).join(", ") + "]";
  const entries = Object.entries(value);
  return entries.length ? "{ " + entries.map(([name, item]) => key(name) + " = " + tomlValue(item)).join(", ") + " }" : "{}";
}
/** A table header and one line for each key, in name order. */
export function tomlTable(header: string, table: TomlTable, sort = true): string[] {
  const entries = Object.entries(table);
  if (sort) entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return ["[" + header + "]", ...entries.map(([name, value]) => key(name) + " = " + tomlValue(value)), ""];
}

export function serializeLock(lock: FamilyLock): string {
  const pinned = (header: string, items: readonly Pinned[]): string[] => [...items].sort(byPath).flatMap(item => [
    "[[" + header + "]]", "path = " + tomlValue(item.path), "sha = " + tomlValue(item.sha), "",
  ]);
  return [
    "# Written by bun run family:add, family:import and family:export. Do not edit it.",
    "# The IDs are the Git object IDs of the same paths in the upstream commit, without the pending patches.",
    "format = " + lock.format, "",
    ...tomlTable("upstream", { ...lock.upstream }, false),
    ...pinned("tree", lock.trees),
    ...pinned("file", lock.files),
    "# Made here from upstream files. The IDs are those of the files in this repository.",
    ...pinned("local", lock.local),
    ...tomlTable("provenance", { ...lock.provenance }, false),
    ...tomlTable("workspace", { resolver: lock.workspace.resolver }),
    ...tomlTable("workspace.package", lock.workspace.package),
    ...tomlTable("workspace.dependencies", lock.workspace.dependencies),
    ...(Object.keys(lock.workspace.lints).length ? tomlTable("workspace.lints", lock.workspace.lints) : []),
    ...lock.pending.flatMap(item => tomlTable("[pending]", { ...item }, false)),
  ].join("\n").trimEnd() + "\n";
}

export function parseLock(text: string): FamilyLock {
  const fail = (what: string): never => { throw new FamilyError(LOCK_FILE + ": " + what); };
  let raw: TomlTable;
  try { raw = Bun.TOML.parse(text) as TomlTable; } catch (error) { return fail("not valid TOML (" + (error as Error).message + ")"); }
  if (raw.format !== 1) fail("unsupported format " + JSON.stringify(raw.format ?? null) + ", expected 1");
  const table = (value: unknown, name: string): TomlTable => isTable(value) ? value : fail("no [" + name + "] table");
  const string = (value: unknown, name: string): string => typeof value === "string" && value !== "" ? value : fail(name + " is missing");
  const pin = (value: unknown, name: string): Pinned => {
    const item = table(value, name);
    const path = string(item.path, name + ".path");
    const sha = string(item.sha, name + ".sha");
    if (!isPlainPath(path)) fail("unsupported path " + JSON.stringify(path));
    if (!OBJECT_ID.test(sha)) fail(path + " has no full object ID");
    return { path, sha };
  };
  const list = (value: unknown, name: string): unknown[] => value === undefined ? [] : Array.isArray(value) ? value : fail(name + " is not a list");
  const pins = (name: string): Pinned[] => list(raw[name], name).map(item => pin(item, name));
  const upstream = table(raw.upstream, "upstream");
  const workspace = table(raw.workspace, "workspace");
  const lock: FamilyLock = {
    format: 1,
    upstream: {
      repository: string(upstream.repository, "upstream.repository"),
      branch: string(upstream.branch, "upstream.branch"),
      commit: string(upstream.commit, "upstream.commit"),
    },
    trees: pins("tree"), files: pins("file"), local: pins("local"),
    provenance: pin(raw.provenance, "provenance"),
    workspace: {
      resolver: string(workspace.resolver, "workspace.resolver"),
      package: table(workspace.package, "workspace.package"),
      dependencies: table(workspace.dependencies ?? {}, "workspace.dependencies"),
      lints: table(workspace.lints ?? {}, "workspace.lints"),
    },
    pending: list(raw.pending, "pending").map(value => {
      const item = table(value, "pending");
      const pending = {
        patch: string(item.patch, "pending.patch"), sha256: string(item.sha256, "pending.sha256"),
        title: string(item.title, "pending.title"), since: string(item.since, "pending.since"),
      };
      if (!PATCH_NAME.test(pending.patch)) fail("unsupported patch name " + JSON.stringify(pending.patch));
      if (!/^[0-9a-f]{64}$/.test(pending.sha256)) fail(pending.patch + " has no SHA-256");
      if (!STABLE_VERSION.test(pending.since)) fail(pending.patch + " has no release version in since");
      return pending;
    }),
  };
  if (!OBJECT_ID.test(lock.upstream.commit)) fail("upstream.commit is not a full commit ID");
  const paths = [...lock.trees, ...lock.files, ...lock.local].map(item => item.path).sort();
  for (const [index, path] of paths.entries()) {
    const other = paths.find((candidate, at) => at !== index && isWithin(path, candidate));
    if (other !== undefined) fail(path + " is recorded twice");
  }
  const names = lock.pending.map(item => item.patch);
  if (names.some((name, index) => index > 0 && names[index - 1]! >= name)) fail("the pending patches are not in order");
  return lock;
}
