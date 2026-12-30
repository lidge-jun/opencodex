import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { withoutGitRepositoryEnv } from "../git-repository-env";

function run(root: string, args: string[], input?: string): Buffer {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: root, env: withoutGitRepositoryEnv(process.env), input, maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !(args[0] === "rev-parse" && result.status === 1)) {
    throw new Error("git " + args[0] + " failed: " + result.stderr.toString().trim());
  }
  return result.stdout;
}

export function git(root: string, ...args: string[]): string {
  return run(root, args).toString();
}

export function resolveCommit(root: string, ref: string): string | undefined {
  return git(root, "rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}").trim() || undefined;
}

export function workingPaths(root: string, ...paths: string[]): string[] {
  return git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths)
    .split("\0").filter(Boolean);
}

/** Read base sources as data, in one batch even for a suite with thousands of files. */
export function baseFiles(root: string, commit: string, include: (path: string) => boolean, ...paths: string[]): Map<string, string> {
  const files = new Map<string, string>();
  const objects = new Map<string, string>();
  for (const row of git(root, "ls-tree", "-rz", commit, "--", ...paths).split("\0")) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    const path = row.slice(tab + 1);
    if (!include(path)) continue;
    const [mode, type, id] = row.slice(0, tab).split(" ");
    if (type !== "blob" || !mode.startsWith("100")) throw new Error("Not a regular file: " + path);
    objects.set(path, id);
  }
  if (!objects.size) return files;
  const data = run(root, ["cat-file", "--batch"], [...objects.values()].join("\n") + "\n");
  let offset = 0;
  for (const [path, id] of objects) {
    const end = data.indexOf(10, offset);
    const [sha, type, size] = data.toString("ascii", offset, end).split(" ");
    offset = end + 1 + Number(size);
    if (sha !== id || type !== "blob" || data[offset] !== 10) throw new Error("Unreadable base file: " + path);
    files.set(path, data.toString("utf8", end + 1, offset));
    offset++;
  }
  return files;
}

export interface FileMetrics { lines: number; sloc: number; comments: number }
export interface FileSnapshot extends FileMetrics { path: string; binary: boolean }

/** Count physical lines. A line containing code and a comment counts once as code. */
export function countLines(data: Uint8Array, hashComments = false): FileMetrics {
  let lines = 0, sloc = 0, comments = 0, block = false;
  for (let i = 0; i < data.length;) {
    lines++;
    let code = false, comment: boolean = block, quote = 0;
    while (i < data.length && data[i] !== 10) {
      const byte = data[i++];
      if (block) {
        if (byte === 42 && data[i] === 47) { block = false; i++; }
      } else if (quote) {
        if (byte === quote) quote = 0;
        else if (byte === 92 && data[i] !== 10) i++;
      } else if (byte === 47 && data[i] === 42) {
        block = comment = true;
        i++;
      } else if ((byte === 47 && data[i] === 47) || (hashComments && byte === 35)) {
        comment = true;
        while (i < data.length && data[i] !== 10) i++;
        break;
      } else if (byte !== 32 && byte !== 9 && byte !== 13) {
        code = true;
        if (byte === 34 || byte === 39 || byte === 96) quote = byte;
      }
    }
    if (code) sloc++;
    else if (comment) comments++;
    i++;
  }
  return { lines, sloc, comments };
}

function scan(root: string, paths: string[]): FileSnapshot[] {
  return paths.map(path => {
    const data = readFileSync(join(root, path));
    const binary = data.subarray(0, 8192).includes(0);
    const metrics = binary ? { lines: 0, sloc: 0, comments: 0 } : countLines(data, /\.(?:sh|py|yaml|yml|toml)$/.test(path));
    return { path, binary, ...metrics };
  });
}

if (parentPort && workerData?.repoSnapshot) parentPort.postMessage(scan(workerData.root, workerData.paths));

/** Keep links in the inventory without following their targets. */
export async function repoSnapshot(root: string): Promise<FileSnapshot[]> {
  const files: FileSnapshot[] = [];
  const paths: string[] = [];
  for (const row of git(root, "ls-files", "--stage", "-z").split("\0")) {
    if (!row) continue;
    const path = row.slice(row.indexOf("\t") + 1);
    if (row.startsWith("100")) paths.push(path);
    else files.push({ path, binary: false, lines: 0, sloc: 0, comments: 0 });
  }
  const count = Math.min(8, availableParallelism(), Math.ceil(paths.length / 1000));
  if (count <= 1) files.push(...scan(root, paths));
  else {
    const groups = Array.from({ length: count }, () => [] as string[]);
    paths.forEach((path, index) => groups[index % count].push(path));
    const parts = await Promise.all(groups.map(group => new Promise<FileSnapshot[]>((resolve, reject) => {
      const worker = new Worker(import.meta.filename, { workerData: { repoSnapshot: true, root, paths: group } });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", code => reject(new Error("Snapshot worker exited without results: " + code)));
    })));
    for (const part of parts) files.push(...part);
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
