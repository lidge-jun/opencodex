import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileNoFollow } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { directLocalHttpFetch } from "../server/direct-local-http";
import { findLiveProxy, proxyIdentityAt } from "../server/proxy-liveness";
import { validSelector, visionIds } from "./skydive-selector";

export function modelFile(): string {
  return join(getConfigDir(), "skydive-model.json");
}

export function savedModel(): string | undefined {
  try {
    // Match the worker's checks so one-shot and live turns trust the same selection.
    const fd = openSync(modelFile(), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) || info.size > 4096) return;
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
  console.log(`Saved ${target}. Listeners using --follow-model will use it for new requests.`);
  return 0;
}
