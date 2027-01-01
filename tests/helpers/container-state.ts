/** Homes and stand-in images for the tests of docker/state.ts and docker/prepare-state.ts. */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { STATE_STORE_FORMATS, type StateStoreFormat } from "../../src/state/formats";
import { writeStateManifest } from "../../src/state/manifest";
import { repoPath } from "./repo-root";

export const imageId = (digit: string): string => [8, 4, 4, 4, 12].map(length => digit.repeat(length)).join("-");

export const CONFIG = {
  port: 0, hostname: "127.0.0.1", codexAutoStart: false, syncResumeHistory: false,
  providers: { mine: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1", allowPrivateNetwork: true, apiKey: "provider-key-before" } }, defaultProvider: "mine",
  clientIntegrations: { codex: false, grok: false, "claude-desktop": false }, claudeCode: { systemEnv: false },
  openaiProviderTierVersion: 2,
};

/** Files a snapshot must never contain, each with a value that can be searched for. */
export const SECRET_FILES: Readonly<Record<string, string>> = {
  "auth.json": JSON.stringify({ marker: "secret-auth-login" }),
  "codex-accounts.json": JSON.stringify({ marker: "secret-codex-account" }),
  "service-api-token": "secret-data-plane-token\n",
  "admin-api-token": "secret-admin-token\n",
  "child/link-key": "secret-link-key\n",
};

export function writeFile(path: string, content: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content) + "\n", { mode: 0o600 });
}

/** The store table of a build that writes these stores in another format. */
export const tableWith = (formats: Record<string, number>): StateStoreFormat[] =>
  STATE_STORE_FORMATS.map(store => formats[store.id] ? { ...store, format: formats[store.id]!, minReader: formats[store.id]! } : store);

export function recordFormats(home: string, version: string, formats: Record<string, number> = {}): void {
  writeStateManifest({ version, configDir: home, stores: tableWith(formats) });
}

/** Path (with "/" on every system) to content hash of every file below a directory, except the locks every process on the home touches. */
export function fileHashes(directory: string, { locks = false } = {}): Record<string, string> {
  const name = (path: string): string => relative(directory, path).split(sep).join("/");
  const lock = /(?:^|\/)(?:home-lease\.|spend-ledger-owner\.sqlite|config-mutation\.sqlite|\.opencodex-owner\.json)/;
  return Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort()
    .filter(path => locks || !lock.test(name(path)))
    .map(path => [name(path), createHash("sha256").update(readFileSync(path)).digest("hex")]));
}

/** The app directory of an image: its own docker/ with an image id, and the source of this repository. */
export function stageImage(directory: string, id: string): string {
  mkdirSync(directory, { recursive: true });
  cpSync(repoPath("docker"), join(directory, "docker"), { recursive: true });
  writeFileSync(join(directory, "docker/image-id"), id + "\n");
  cpSync(repoPath("package.json"), join(directory, "package.json"));
  for (const name of ["src", "node_modules", "data", "scripts"]) symlinkSync(repoPath(name), join(directory, name));
  return directory;
}
