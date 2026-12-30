#!/usr/bin/env bun
/**
 * State registry gate: every data file name written in `src/` is either a registered store
 * (`src/state/formats.ts`) or listed below with the reason it is not one.
 *
 * A store nobody registered has no format number and no rollback rule, so an update could not tell
 * whether an older build may still read it.
 *
 * Usage:
 *   bun run check:state-registry
 */
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { STATE_STORE_FORMATS } from "../src/state/formats";
import { stringLiterals } from "./lib/string-literals";

/** The table names every store, so scanning it would register each name by itself. */
const REGISTRY_SOURCE = "src/state/formats.ts";
const SOURCES = new Bun.Glob("src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");

/** Names that may appear in `src/` without being OpenCodex state, grouped by the reason. */
const NON_STORE_GROUPS: Record<string, readonly string[]> = {
  "the manifest written from the table; it records other stores": ["state-manifest.json"],
  "part of a registered store's name, completed at run time": [
    ".unreadable.json", // pending-teardown-*.unreadable.json
    "*.delta.jsonl", // responses-state.json.delta.jsonl
    "*.lock.sqlite", // *-reset-grant-ledger.json.lock.sqlite
    "*-v*.sqlite", // routing-history-v*.sqlite
    "pending.jsonl", // usage-segments/*.pending.jsonl
  ],
  "temporary file renamed over a registered store": [".purge-*-*.jsonl"],
  "owner record inside a lock directory, removed with the lock": ["owner.json", "claim.json", "v*-*-*-*.json"],
  "path in an admission snapshot that no code writes": ["*.ocx-backup.json"],
  "private file of one running session or command, removed when it ends": [
    "catalog.json", "client-tools.json", "result.json",
  ],
  "record beside an installed program while an update replaces it": [
    ".ocx-recovery.json", ".ocx-swap.json", ".ocx-update-owner.json", "transaction.json",
  ],
  "file on a remote machine outside its OpenCodex home": ["no-proxy-receipt.json"],
  "file at a path the user chooses, or its placeholder in help text": ["bundle.json", "profile.json", "requests.jsonl"],
  "suggested filename of a client config export": [
    "*-models.json", "aside-models.json", "cline-config-bundle.json", "factory-settings.json", "gentle-shell-models.json",
    "github-copilot-app-provider.json", "omo-models.json", "pi-models.json", "prime-models.json", "qoder-cn-settings.json",
    "qoder-settings.json", "t3code-settings.json",
  ],
  "configuration or state owned by a client program": [
    "_meta.json", "-cc.json", ".claude.json", "accounts.json", "admin_settings.json", "clawdbot.json", "cline_mcp_settings.json",
    "data.db", "gateway-models.json", "kilo.json", "lazycodex-install.json", "marketplace.json", "mcp-approvals.json", "mcp.json",
    "openclaw.json", "opencode.json", "orca-data.json", "picker.json", "plugin.json", "product.json",
    "provider_config.json", "providers.json", "setting.json", "settings.local.json", "state.db",
    "system-defaults.json",
  ],
  "database or cache owned by Codex": ["history.jsonl", "logs_2.sqlite", "models_cache.json", "state.sqlite", "state_5.sqlite"],
  "credential store of another program, read or imported": [
    ".credentials.json", "application_default_credentials.json", "cache.db", "cc-switch.db", "data.sqlite3",
    "credentials.json", "oidc_tokens.json", "oidc_tokens.sealed.json",
  ],
  "browser certificate database (NSS)": ["cert8.db", "cert9.db", "key3.db", "key4.db", "secmod.db"],
  "package metadata": [
    ".package-lock.json", "codex-package.json", "index.db", "native-set.json", "npm-shrinkwrap.json", "package-lock.json", "package.json", "tauri.conf.json",
  ],
  "release asset or remote document": ["*.capabilities.json", "*.signatures.json", "*.tree.json", "api.json", "latest.json"],
  "data file shipped with the program": [
    "capability-map.json", "registry.schema.json", "registry.v1.json",
    "022_protocol_v1_cases.json", "024_live_v1_cases.json", "compatibility-version.json", "live-v1-cases.json", "protocol-v1-cases.json",
    "roster-pinned-models.json", "service-home-package-only-protocol.json", "service-home-protocol.json", "shipped-reasoning-lists.json",
    "shipped-reasoning-sets.json", "update-contract.json", "upstream-models.json",
  ],
  "text that is not a filename": [
    "1.json", // the shell argument "$1.json" in the link receipt reader (link-receipts/*.json)
    "responses-core.protocol.json", // prefix of a conformance case id
  ],
};

export const NON_STORE_FILENAMES: ReadonlyMap<string, string> = new Map(
  Object.entries(NON_STORE_GROUPS).flatMap(([reason, names]) => names.map(name => [name, reason] as const)),
);

export interface StateRegistryReport {
  files: number;
  /** Distinct names found, with every place each one is written. */
  names: Map<string, string[]>;
  /** Templates such as `*.json` that name no file the check could look up. */
  dynamic: string[];
  unregistered: { name: string; places: string[] }[];
}

/** `(` after the extension is a method call in an embedded script, such as `response.json()`. */
const FILENAME = /[\w.@*-]*\.(?:jsonl|json|sqlite3?|db)(?![\w(])/g;

export function filenamesIn(text: string): string[] {
  return [...text.matchAll(FILENAME)].map(match => match[0].replace(/\*+/g, "*"));
}

/** True when nothing but the extension is written down. */
function isDynamic(name: string): boolean {
  return !/[A-Za-z0-9]/.test(name.replace(/\.(?:jsonl|json|sqlite3?|db)$/, ""));
}

/**
 * Sound pre-filter: a source without `.(json|sqlite|db)` or any JS escape that can spell one of
 * its characters (identity escapes of `. d e i j l o q s`, hex/unicode/octal escapes, or a line
 * continuation) cannot emit a `FILENAME` match after string-literal unescaping.
 */
const POTENTIAL_DATA_EXTENSION = /(?:\.|\\.)(?:json|sqlite|db)|\\(?:[\r\n\u2028\u2029]|[deijloqsux0-7.])/i;

export function checkStateRegistry(
  root: string,
  stores: readonly { filename: string }[] = STATE_STORE_FORMATS,
  nonStores: { has(name: string): boolean } = NON_STORE_FILENAMES,
): StateRegistryReport {
  const names = new Map<string, string[]>();
  const dynamic: string[] = [];
  let files = 0;
  for (const found of [...SOURCES.scanSync({ cwd: root })].sort()) {
    const path = found.replaceAll("\\", "/");
    if (path === REGISTRY_SOURCE) continue;
    files += 1;
    const source = readFileSync(join(root, found), "utf8");
    if (!POTENTIAL_DATA_EXTENSION.test(source)) continue;
    for (const { text, line } of stringLiterals(source)) {
      for (const name of filenamesIn(text)) {
        const place = `${path}:${line}`;
        if (isDynamic(name)) dynamic.push(place);
        else names.set(name, [...(names.get(name) ?? []), place]);
      }
    }
  }
  const registered = new Set(stores.map(({ filename }) => basename(filename)));
  const unregistered = [...names]
    .filter(([name]) => !registered.has(name) && !nonStores.has(name))
    .map(([name, places]) => ({ name, places }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return { files, names, dynamic, unregistered };
}

export function formatStateRegistryReport(report: StateRegistryReport): string {
  const lines = [
    `State registry: ${report.names.size} distinct filenames in ${report.files} source files, ${report.unregistered.length} unregistered.`,
    `Caveat: this is a static scan of string literals. A filename assembled at run time is not caught; ${report.dynamic.length} literals carry only an extension or a placeholder and were skipped.`,
    "Names are compared without their directory, so a new store that reuses a listed name is not caught either.",
  ];
  for (const { name, places } of report.unregistered) lines.push(`  unregistered: ${name} (${places.slice(0, 3).join(", ")})`);
  if (report.unregistered.length > 0) {
    lines.push("Add a store to src/state/formats.ts, or a name that is not OpenCodex state to NON_STORE_GROUPS in scripts/check-state-registry.ts.");
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const report = checkStateRegistry(resolve(process.argv[2] ?? join(import.meta.dir, "..")));
  const failed = report.unregistered.length > 0;
  (failed ? console.error : console.log)(formatStateRegistryReport(report));
  if (failed) process.exitCode = 1;
}
