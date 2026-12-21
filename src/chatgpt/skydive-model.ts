import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileNoFollow } from "../config/atomic-write";
import { windowsDraft, windowsPreference } from "./skydive-windows";
import { getConfigDir } from "../config/paths";
import { directLocalHttpFetch } from "../server/direct-local-http";
import { findLiveProxy, proxyIdentityAt } from "../server/proxy-liveness";

export function modelFile(): string {
  return join(getConfigDir(), "skydive-model.json");
}

export function validSelector(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 256 && !/^-|[\s\p{Cc}\p{Cf}]/u.test(id);
}

export async function savedModel(signal?: AbortSignal): Promise<string | undefined> {
  try {
    // Match the worker's checks so one-shot and live turns trust the same selection.
    const file = modelFile();
    if (process.platform === "win32") {
      const snapshot = await windowsPreference(file, signal);
      const id = snapshot && JSON.parse(snapshot)?.model;
      return validSelector(id) ? id : undefined;
    }
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > 4096) return;
      if (info.uid !== process.getuid?.() || (info.mode & 0o022)) return;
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

export function saveModel(file: string, target: string,
  verify = process.platform === "win32" ? windowsDraft : undefined) {
  const content = JSON.stringify({ model: target }) + "\n";
  atomicWriteFileNoFollow(file, content, undefined, {
    beforeRename(temp) {
      if (verify && verify(temp) !== content) throw new Error("Cannot verify the Skydive preference.");
    },
  });
}

export async function chooseModel(port: number, target?: string): Promise<number> {
  const result = await directLocalHttpFetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(15_000) });
  if (!result.ok) {
    console.error("Could not read /v1/models. Check local proxy access.");
    return 1;
  }
  const ids = visionIds(await result.json());
  if (!target) {
    const current = await savedModel();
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
  saveModel(modelFile(), target);
  console.log(`Saved ${target}. Listeners using --follow-model will use it for new requests.`);
  return 0;
}
