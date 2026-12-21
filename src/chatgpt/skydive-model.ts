import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileNoFollow } from "../config/atomic-write";
import { verifySecretPathAcl } from "../lib/windows-secret-acl";
import { getConfigDir } from "../config/paths";
import { directLocalHttpFetch } from "../server/direct-local-http";
import { findLiveProxy, proxyIdentityAt } from "../server/proxy-liveness";

export function modelFile(): string {
  return join(getConfigDir(), "skydive-model.json");
}

export function validSelector(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256 && !/^-|[\s\p{Cc}\p{Cf}]/u.test(id);
}

export function savedModel(): string | undefined {
  try {
    // Match the worker's checks so one-shot and live turns trust the same selection.
    const file = modelFile();
    const windows = process.platform === "win32";
    if (windows && !lstatSync(file).isFile()) return;
    const fd = openSync(file, windows ? constants.O_RDONLY :
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > 4096) return;
      if (windows) {
        // Windows mode bits cannot establish file ownership or write access.
        // Verify the same object that was opened, including after an atomic switch.
        if (!verifySecretPathAcl(file)) return;
        const current = lstatSync(file, { bigint: true });
        const opened = fstatSync(fd, { bigint: true });
        if (!current.isFile() || current.ino !== opened.ino || current.dev !== opened.dev) return;
      } else if (info.uid !== process.getuid?.() || (info.mode & 0o022)) return;
      const id = JSON.parse(readFileSync(fd, "utf8"))?.model;
      return validSelector(id) ? id : undefined;
    } finally { closeSync(fd); }
  } catch {
    // Never substitute the general chat default for a missing screen destination.
    return undefined;
  }
}

export async function localProxy() {
  const live = await findLiveProxy();
  const identity = live && await proxyIdentityAt(live.port, {
    hostname: "127.0.0.1", expectedPid: live.pid ?? undefined,
  });
  if (!live || !identity?.pid || identity.packageTreeFenced) return null;
  return { port: live.port, pid: identity.pid };
}

// Use public IDs verbatim, including aliases. A provider's internal model name
// can route differently if another provider offers the same name.
export function visionIds(catalog: unknown): string[] {
  const rows = (catalog as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) return [];
  const ids = new Set<string>();
  for (const row of rows) {
    const caps = row?.capabilities;
    if (!validSelector(row?.id) || caps?.supports_vision === false) continue;
    const modalities = caps?.input_modalities;
    if (Array.isArray(modalities) ? modalities.includes("image") : caps?.supports_vision === true) ids.add(row.id);
  }
  return [...ids].sort();
}

export async function chooseModel(port: number, target?: string): Promise<number> {
  const result = await directLocalHttpFetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(15_000) });
  if (!result.ok) {
    console.error("Could not read /v1/models. Check local proxy access.");
    return 1;
  }
  const ids = visionIds(await result.json());
  if (!target) {
    const current = savedModel();
    console.log(`Saved Skydive model: ${current ?? "(none)"}`);
    if (!ids.length) console.log("No models advertise image input.");
    for (const id of ids) console.log(`${current === id ? "*" : " "} ${id}`);
    return 0;
  }
  if (!ids.includes(target)) {
    console.error("Choose a listed image-capable ID. The saved model is unchanged.");
    return 1;
  }
  mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });
  atomicWriteFileNoFollow(modelFile(), JSON.stringify({ model: target }) + "\n");
  if (process.platform === "win32" && savedModel() !== target) {
    console.error("Cannot verify the saved Skydive preference. Check your OpenCodex home permissions.");
    return 1;
  }
  console.log(`Saved ${target}. Listeners using --follow-model will use it for new requests.`);
  return 0;
}
