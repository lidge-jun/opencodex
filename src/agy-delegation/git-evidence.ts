import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { baseScopedEnv } from "../adapters/coding-agent/turn";

export const MAX_SNAPSHOT_ENTRIES = 2_000;
export const MAX_HASHED_FILES = 500;
export const MAX_HASH_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_REPORTED_CHANGED_FILES = 200;

const GIT_TIMEOUT_MS = 5_000;
const MAX_GIT_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface GitSnapshotEntry {
  status: string;
  stagedHash?: string;
  worktreeDigest: string;
}

export interface GitWorkspaceSnapshot {
  repoRoot: string;
  headSha: string | null;
  entries: Map<string, GitSnapshotEntry>;
  truncated: boolean;
}

export interface GitDiffResult {
  gitRepo: boolean;
  changedFiles: string[];
  changedFilesStatus: "observed" | "unavailable" | "truncated";
  headChanged: boolean;
  snapshotTruncated: boolean;
}

export type RunGitCommand = (workspaceDir: string, args: readonly string[]) => Promise<string | null>;

function defaultRunGitCommand(workspaceDir: string, args: readonly string[]): Promise<string | null> {
  return new Promise(resolve => {
    execFile(
      "git",
      ["-C", workspaceDir, ...args],
      {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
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

/** Parse `git status --porcelain=v1 -z` output into a bounded map of relativePath -> status code. */
export function parseGitPorcelainZ(stdout: string, maxEntries = MAX_SNAPSHOT_ENTRIES): {
  statuses: Map<string, string>;
  truncated: boolean;
} {
  const statuses = new Map<string, string>();
  let truncated = false;
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    if (statuses.size >= maxEntries) {
      truncated = true;
      break;
    }
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (!path) continue;
    statuses.set(path, status);
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const origPath = entries[i + 1];
      if (origPath) {
        if (statuses.size < maxEntries) statuses.set(origPath, status);
        else truncated = true;
        i++;
      }
    }
  }
  return { statuses, truncated };
}

/** Parse `git diff --cached --raw -z` to map staged paths to their index blob OID. */
export function parseGitDiffCachedRawZ(stdout: string): Map<string, string> {
  const staged = new Map<string, string>();
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const header = tokens[i];
    if (!header || !header.startsWith(":")) continue;
    const parts = header.slice(1).split(" ");
    if (parts.length < 5) continue;
    const dstHash = parts[3] ?? "";
    const statusToken = parts[4] ?? "";
    const path1 = tokens[i + 1];
    if (!path1) continue;
    i++;
    if (statusToken.startsWith("R") || statusToken.startsWith("C")) {
      const path2 = tokens[i + 1];
      if (path2) {
        staged.set(path1, `SRC:${dstHash}`);
        staged.set(path2, dstHash);
        i++;
        continue;
      }
    }
    staged.set(path1, dstHash);
  }
  return staged;
}

async function fingerprintWorktreePath(repoRoot: string, relPath: string): Promise<string> {
  const fullPath = join(repoRoot, relPath);
  try {
    const info = await lstat(fullPath);
    if (info.isSymbolicLink()) {
      const target = await readlink(fullPath);
      return `SYM:${createHash("sha256").update(target).digest("hex")}`;
    }
    if (info.isDirectory()) return "DIR";
    if (!info.isFile()) return "OTHER";
    if (info.size > MAX_HASH_FILE_BYTES) {
      return `META:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    }
    const bytes = await readFile(fullPath);
    return `SHA256:${createHash("sha256").update(bytes).digest("hex")}`;
  } catch {
    return "DELETED";
  }
}

/**
 * Capture a bounded, read-only workspace snapshot covering HEAD, staged index blobs,
 * and SHA-256 digests of dirty tracked and untracked worktree files.
 */
export async function captureGitWorkspaceSnapshot(
  workspaceDir: string,
  runGit: RunGitCommand = defaultRunGitCommand,
): Promise<GitWorkspaceSnapshot | null> {
  try {
    const topOut = await runGit(workspaceDir, ["rev-parse", "--show-toplevel"]);
    const repoRoot = topOut?.trim();
    if (!repoRoot) return null;

    const [headOut, statusOut, cachedOut] = await Promise.all([
      runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]),
      runGit(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]),
      runGit(repoRoot, ["diff", "--cached", "--raw", "-z"]),
    ]);
    if (statusOut === null) return null;

    const headSha = headOut?.trim() || null;
    const { statuses, truncated: statusTruncated } = parseGitPorcelainZ(statusOut, MAX_SNAPSHOT_ENTRIES);
    const stagedHashes = cachedOut ? parseGitDiffCachedRawZ(cachedOut) : new Map<string, string>();

    const entries = new Map<string, GitSnapshotEntry>();
    let hashed = 0;
    let hashTruncated = false;

    const paths = new Set<string>([...statuses.keys(), ...stagedHashes.keys()]);
    for (const relPath of paths) {
      if (hashed >= MAX_HASHED_FILES) {
        hashTruncated = true;
        break;
      }
      hashed++;
      const status = statuses.get(relPath) ?? "  ";
      const stagedHash = stagedHashes.get(relPath);
      const worktreeDigest = await fingerprintWorktreePath(repoRoot, relPath);
      entries.set(relPath, {
        status,
        ...(stagedHash !== undefined ? { stagedHash } : {}),
        worktreeDigest,
      });
    }

    return {
      repoRoot,
      headSha,
      entries,
      truncated: statusTruncated || hashTruncated,
    };
  } catch {
    return null;
  }
}

/** Compare pre- and post-delegation snapshots, including dirty-file content edits and HEAD moves. */
export async function diffGitWorkspaceSnapshots(
  before: GitWorkspaceSnapshot | null,
  after: GitWorkspaceSnapshot | null,
  runGit: RunGitCommand = defaultRunGitCommand,
  maxFiles = MAX_REPORTED_CHANGED_FILES,
): Promise<GitDiffResult> {
  if (!before || !after) {
    return {
      gitRepo: false,
      changedFiles: [],
      changedFilesStatus: "unavailable",
      headChanged: false,
      snapshotTruncated: false,
    };
  }

  const changed = new Set<string>();
  for (const [path, afterEntry] of after.entries) {
    const beforeEntry = before.entries.get(path);
    if (
      !beforeEntry
      || beforeEntry.status !== afterEntry.status
      || beforeEntry.stagedHash !== afterEntry.stagedHash
      || beforeEntry.worktreeDigest !== afterEntry.worktreeDigest
    ) {
      changed.add(path);
    }
  }
  for (const path of before.entries.keys()) {
    if (!after.entries.has(path)) {
      changed.add(path);
    }
  }

  const headChanged = before.headSha !== after.headSha;
  if (headChanged && after.headSha) {
    const diffArgs = before.headSha
      ? ["diff", "--name-only", "--no-renames", "-z", before.headSha, after.headSha]
      : ["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", "--root", after.headSha];
    const committedOut = await runGit(after.repoRoot, diffArgs);
    if (committedOut) {
      for (const path of committedOut.split("\0")) {
        if (path) changed.add(path);
      }
    }
  }

  const sorted = [...changed].sort();
  const snapshotTruncated = before.truncated || after.truncated;
  if (sorted.length > maxFiles) {
    return {
      gitRepo: true,
      changedFiles: sorted.slice(0, maxFiles),
      changedFilesStatus: "truncated",
      headChanged,
      snapshotTruncated,
    };
  }
  return {
    gitRepo: true,
    changedFiles: sorted,
    changedFilesStatus: "observed",
    headChanged,
    snapshotTruncated,
  };
}
