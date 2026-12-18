import { lstat, opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// Admission thresholds, not a disk quota. Already-running children can still append.
const DEFAULT_LIMITS = { bytes: 256 * 1024 * 1024, entries: 512 };
const pending = new Map<string, Promise<boolean>>();

/** Inspect one project, without reading transcripts, traversing subdirectories or deleting files. */
export async function projectHasTranscriptCapacity(directory: string, limits = DEFAULT_LIMITS): Promise<boolean> {
  try {
    let project;
    try {
      project = await lstat(directory);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (!project.isDirectory() || project.isSymbolicLink()) return false;
    let bytes = 0;
    let entries = 0;
    const batch: string[] = [];
    const measure = async (): Promise<boolean> => {
      const files = await Promise.all(batch.map(path => lstat(path)));
      batch.length = 0;
      for (const file of files) {
        if (!file.isFile() || !Number.isSafeInteger(file.size) || file.size < 0) return false;
        bytes += file.size;
      }
      return bytes < limits.bytes;
    };
    for await (const entry of await opendir(directory)) {
      if (++entries >= limits.entries) return false;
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
export function claudeTranscriptCapacity(): Promise<boolean> {
  try {
    const project = process.cwd().replace(/[^a-zA-Z0-9]/g, "-");
    if (!project || project.length > 200) return Promise.resolve(false);
    const config = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
    const directory = resolve(config, "projects", project);
    const current = pending.get(directory);
    if (current) return current;
    const check = projectHasTranscriptCapacity(directory).finally(() => pending.delete(directory));
    pending.set(directory, check);
    return check;
  } catch {
    return Promise.resolve(false);
  }
}
