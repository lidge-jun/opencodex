import { execFile } from "node:child_process";
import { baseScopedEnv } from "../adapters/coding-agent/turn";

export type GitStatusSnapshot = Map<string, string>;

export interface GitDiffResult {
  gitRepo: boolean;
  changedFiles: string[];
  changedFilesStatus: "observed" | "unavailable" | "truncated";
}

export type RunGitStatus = (workspaceDir: string) => Promise<string | null>;

const MAX_GIT_STATUS_BYTES = 1024 * 1024;
const GIT_STATUS_TIMEOUT_MS = 5_000;
const MAX_REPORTED_CHANGED_FILES = 200;

function defaultRunGitStatus(workspaceDir: string): Promise<string | null> {
  return new Promise(resolve => {
    execFile(
      "git",
      ["-C", workspaceDir, "status", "--porcelain=v1", "-z", "-uall"],
      {
        encoding: "utf8",
        timeout: GIT_STATUS_TIMEOUT_MS,
        maxBuffer: MAX_GIT_STATUS_BYTES,
        windowsHide: true,
        env: baseScopedEnv(),
      },
      (error, stdout) => {
        if (error || typeof stdout !== "string") {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/** Parse `git status --porcelain=v1 -z` output into a map of relativePath -> status code. */
export function parseGitPorcelainZ(stdout: string): GitStatusSnapshot {
  const snapshot: GitStatusSnapshot = new Map();
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (!path) continue;
    snapshot.set(path, status);
    // Renames/copies in -z format emit an extra NUL-separated source path next.
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const origPath = entries[i + 1];
      if (origPath) {
        snapshot.set(origPath, status);
        i++;
      }
    }
  }
  return snapshot;
}

export async function captureGitStatusSnapshot(
  workspaceDir: string,
  runGit: RunGitStatus = defaultRunGitStatus,
): Promise<GitStatusSnapshot | null> {
  try {
    const stdout = await runGit(workspaceDir);
    return stdout === null ? null : parseGitPorcelainZ(stdout);
  } catch {
    return null;
  }
}

export function diffGitStatusSnapshots(
  before: GitStatusSnapshot | null,
  after: GitStatusSnapshot | null,
  maxFiles = MAX_REPORTED_CHANGED_FILES,
): GitDiffResult {
  if (!before || !after) {
    return { gitRepo: false, changedFiles: [], changedFilesStatus: "unavailable" };
  }
  const changed = new Set<string>();
  for (const [path, status] of after) {
    if (before.get(path) !== status) changed.add(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) changed.add(path);
  }
  const sorted = [...changed].sort();
  if (sorted.length > maxFiles) {
    return { gitRepo: true, changedFiles: sorted.slice(0, maxFiles), changedFilesStatus: "truncated" };
  }
  return { gitRepo: true, changedFiles: sorted, changedFilesStatus: "observed" };
}
