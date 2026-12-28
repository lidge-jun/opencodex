/**
 * Creating the ownership record that lets `ocx uninstall` remove a config home.
 *
 * A home can only be claimed while it is empty, so a command has to claim a new home before it
 * creates anything there, its own locks included. Plain ESM because the npm launcher takes the first
 * lock of `ocx sync` under Node, before Bun runs. src/lib/config-ownership.ts owns everything else
 * about the record.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const CONFIG_OWNER_FILE = ".opencodex-owner.json";
export const CONFIG_UNINSTALL_MANIFEST = ".opencodex-uninstall.json";
/** @type {readonly string[]} */
export const INITIAL_OWNED_PATHS = [
  ".star-prompted",
  "artifacts",
  "auth.json",
  "auth.store.lock",
  "admin-api-token",
  "catalog-backup.json",
  "claude-env.sh",
  "codex-accounts.json",
  "codex-runtime-clamp.json",
  "codex-runtime.json",
  "codex-shim.autorestore.lock",
  "codex-shim.json",
  "config.json",
  "config-mutation.sqlite",
  "config-mutation.sqlite-journal",
  "config-mutation.sqlite-shm",
  "config-mutation.sqlite-wal",
  "codex-affinity.sqlite",
  "codex-affinity.sqlite-journal",
  "codex-affinity.sqlite-shm",
  "codex-affinity.sqlite-wal",
  "local-credentials.json",
  "local-credential-observers",
  "local-credential-publication.sqlite",
  "local-credential-publication.sqlite-journal",
  "crash.log",
  "home-lease.json",
  "home-lease.json.tmp",
  "home-lease.sqlite",
  "home-lease.sqlite-journal",
  "home-lease.sqlite-shm",
  "home-lease.sqlite-wal",
  "kimi-device-id",
  "mimo-client-id",
  "ocx.pid",
  "owned-processes.json",
  "opencodex-service-launcher.js",
  "opencodex-service-launcher.vbs",
  "opencodex-service-task.xml",
  "opencodex-service.cmd",
  "opencodex-tray-offline.ico",
  "opencodex-tray-offline-update.ico",
  "opencodex-tray-online.ico",
  "opencodex-tray-online-update.ico",
  "opencodex-tray-warning.ico",
  "opencodex-tray-warning-update.ico",
  "opencodex-tray.ps1",
  "responses-state.json",
  "runtime-port.json",
  "service-api-token",
  "service-state.json",
  "service.log",
  "system-env-port",
  "thought-signature-replay.json",
  "tray-heartbeat.json",
  "tray-state.json",
  "update-job.json",
  "usage-debug.jsonl",
  "usage.jsonl",
  "version.json",
  "winsw",
];

/** Create the record in an empty real directory; null when it holds anything or is a link. */
export function createOwnership(configDir) {
  const rootStat = lstatSync(configDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || readdirSync(configDir).length !== 0) return null;
  const owner = {
    version: 1,
    ownerId: randomUUID(),
    root: realpathSync.native(resolve(configDir)),
  };
  const manifest = { ...owner, paths: [...INITIAL_OWNED_PATHS] };
  // Manifest first, owner marker second; uninstall deletes them in the reverse order (owner marker,
  // then manifest). Both leave a manifest without an owner marker in between, told apart by the
  // tombstone: creation's manifest never carries one, so a home still being created is never
  // mistaken for a stopped uninstall.
  writeFileSync(join(configDir, CONFIG_UNINSTALL_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  try {
    writeFileSync(join(configDir, CONFIG_OWNER_FILE), `${JSON.stringify(owner, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    try { unlinkSync(join(configDir, CONFIG_UNINSTALL_MANIFEST)); } catch { /* incomplete metadata fails closed */ }
    throw error;
  }
  return { owner, manifest };
}

/**
 * Claim `configDir` if it is absent or empty, before a command takes a lock in it. A home that holds
 * anything is left as it is. Another process creating the same home first is the expected race and
 * its record stands. Any other failure is left to the caller's next step, which writes to the same
 * directory and reports it.
 */
export function claimEmptyHome(configDir) {
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    createOwnership(configDir);
  } catch { /* the caller's lock acquisition reports an unusable home */ }
}
