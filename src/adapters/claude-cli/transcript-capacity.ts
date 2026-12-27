import { lstat, opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Admission thresholds, not a disk quota. Already-running children can still append.
const DEFAULT_LIMITS = { bytes: 256 * 1024 * 1024, entries: 512 };
// A full inspection queue says nothing about a project's transcript size.
export type TranscriptAdmission = boolean | "busy";
// Timed-out filesystem calls are not cancellable. Retain their settled admission
// until the underlying work drains, even if the configured directory changes.
export function createTranscriptAdmission(
  inspect: (directory: string, signal: AbortSignal) => Promise<boolean>,
  timeoutMs = 1_500,
) {
  const pending = new Map<string, Promise<boolean>>();
  return (directory: string): Promise<TranscriptAdmission> => {
    const current = pending.get(directory);
    if (current) return current;
    if (pending.size >= 4) return Promise.resolve("busy");
    const controller = new AbortController();
    const admission = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        controller.abort();
        resolve(false);
      }, timeoutMs);
      const finish = (allowed: boolean) => {
        clearTimeout(timer);
        pending.delete(directory);
        resolve(allowed);
      };
      void Promise.resolve().then(() => inspect(directory, controller.signal))
        .then(finish, () => finish(false));
    });
    pending.set(directory, admission);
    return admission;
  };
}

const admit = createTranscriptAdmission((directory, signal) =>
  projectHasTranscriptCapacity(directory, DEFAULT_LIMITS, signal));

/** Only detach this waiter. Other turns can still use the shared result. */
export async function waitForTranscriptCapacity(
  check: () => Promise<TranscriptAdmission>, signal?: AbortSignal,
): Promise<TranscriptAdmission> {
  if (signal?.aborted) return false;
  if (!signal) return check();
  let cancel!: () => void;
  const aborted = new Promise<false>(resolve => { cancel = () => resolve(false); });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([check(), aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** Inspect one project, without reading transcripts, traversing subdirectories or deleting files. */
export async function projectHasTranscriptCapacity(directory: string, limits = DEFAULT_LIMITS, signal?: AbortSignal): Promise<boolean> {
  try {
    let project;
    try {
      project = await lstat(directory);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (signal?.aborted || !project.isDirectory() || project.isSymbolicLink()) return false;
    let bytes = 0;
    let entries = 0;
    const batch: string[] = [];
    const measure = async (): Promise<boolean> => {
      if (signal?.aborted) return false;
      const files = await Promise.allSettled(batch.map(path => lstat(path)));
      batch.length = 0;
      if (signal?.aborted) return false;
      for (const result of files) {
        if (result.status === "rejected") return false;
        const file = result.value;
        if (!file.isFile() || !Number.isSafeInteger(file.size) || file.size < 0) return false;
        bytes += file.size;
      }
      return bytes < limits.bytes;
    };
    const handle = await opendir(directory);
    if (signal?.aborted) {
      await handle.close();
      return false;
    }
    for await (const entry of handle) {
      if (signal?.aborted || ++entries >= limits.entries) return false;
      if (!entry.name.endsWith(".jsonl")) continue;
      batch.push(join(directory, entry.name));
      if (batch.length === 16 && !await measure()) return false;
    }
    return batch.length === 0 || await measure();
  } catch {
    // An uncertain inventory may still serve the request using stateless replay.
    return false;
  }
}

/** Claude Code names ordinary project directories from the absolute working directory.
 * Longer names use a CLI-specific hash. Do not guess at that location or scan sibling projects. */
export function claudeTranscriptCapacity(configDirOverride?: string): Promise<TranscriptAdmission> {
  try {
    const project = process.cwd().replace(/[^a-zA-Z0-9]/g, "-");
    if (!project || project.length > 200) return Promise.resolve(false);
    const config = configDirOverride?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
    const directory = resolve(config, "projects", project);
    return admit(directory);
  } catch {
    return Promise.resolve(false);
  }
}
