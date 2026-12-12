import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { join, posix, relative, win32 } from "node:path";
import { baseScopedEnv } from "../adapters/coding-agent/turn";

export const MAX_SNAPSHOT_ENTRIES = 2_000;
export const MAX_HASHED_FILES = 500;
export const MAX_HASH_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_REPORTED_CHANGED_FILES = 200;

const GIT_TIMEOUT_MS = 5_000;
const MAX_GIT_OUTPUT_BYTES = 2 * 1024 * 1024;
const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

function emptyTreeOidForCommit(commitSha: string): string {
  return /^[0-9a-f]{64}$/i.test(commitSha) ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1;
}

export interface GitSnapshotEntry {
  status: string;
  stagedHash?: string;
  worktreeDigest: string;
}

export type GitHeadState = "commit" | "unborn" | "unavailable";

export interface GitWorkspaceSnapshot {
  repoRoot: string;
  workspaceDir: string;
  workspacePrefix: string;
  headSha: string | null;
  headState: GitHeadState;
  indexEvidenceAvailable: boolean;
  statusTruncated: boolean;
  incomplete: boolean;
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

export type RunGitCommand = (
  workspaceDir: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<string | null>;

function defaultRunGitCommand(
  workspaceDir: string,
  args: readonly string[],
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<string | null> {
  const boundedTimeout = Math.max(100, Math.min(GIT_TIMEOUT_MS, timeoutMs));
  return new Promise(resolve => {
    execFile(
      "git",
      ["-C", workspaceDir, ...args],
      {
        encoding: "utf8",
        timeout: boundedTimeout,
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

function normalizeGitPath(p: string): string {
  return p.replace(/^\.\//, "").replace(/\/+$/, "");
}

function computeWorkspacePrefix(repoRoot: string, workspaceDir: string, platform: NodeJS.Platform): string | null {
  const pathImpl = platform === "win32" ? win32 : posix;
  const rel = pathImpl.relative(repoRoot, workspaceDir);
  if (!rel || rel === ".") return "";
  if (rel === ".." || rel.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(rel)) {
    return null;
  }
  const normalized = platform === "win32" ? rel.replace(/\\/g, "/") : rel;
  return normalized.replace(/\/+$/, "");
}

function buildLiteralScopeArgs(workspacePrefix: string): string[] {
  return workspacePrefix ? ["--", `:(literal)${workspacePrefix}`] : [];
}

/** Rebase a repository-root-relative path to the delegated workspace, or return null if outside. */
export function rebaseRepoPathToWorkspace(
  repoRelPath: string,
  workspacePrefix: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const clean = normalizeGitPath(repoRelPath);
  if (!clean) return null;
  if (!workspacePrefix) return clean;
  const prefix = `${workspacePrefix}/`;
  const matches = platform === "win32"
    ? clean.toLowerCase().startsWith(prefix.toLowerCase())
    : clean.startsWith(prefix);
  if (!matches) return null;
  const rebased = clean.slice(prefix.length);
  return rebased || null;
}

/** Parse `git status --porcelain=v1 -z` output into a bounded map of workspace-relative path -> status code. */
export function parseGitPorcelainZ(
  stdout: string,
  maxEntries = MAX_SNAPSHOT_ENTRIES,
  workspacePrefix = "",
  platform: NodeJS.Platform = process.platform,
): {
  statuses: Map<string, string>;
  truncated: boolean;
} {
  const statuses = new Map<string, string>();
  let truncated = false;
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const rawPath = entry.slice(3);
    const path = rebaseRepoPathToWorkspace(rawPath, workspacePrefix, platform);
    if (path) {
      if (statuses.size >= maxEntries) {
        truncated = true;
        break;
      }
      statuses.set(path, status);
    }
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const origRaw = entries[i + 1];
      if (origRaw) {
        const origPath = rebaseRepoPathToWorkspace(origRaw, workspacePrefix, platform);
        if (origPath) {
          if (statuses.size < maxEntries) statuses.set(origPath, status);
          else {
            truncated = true;
            i++;
            break;
          }
        }
        i++;
      }
    }
  }
  return { statuses, truncated };
}

/** Parse `git diff --cached --raw -z` to map workspace-relative staged paths to their index mode + blob OID. */
export function parseGitDiffCachedRawZ(
  stdout: string,
  workspacePrefix = "",
  platform: NodeJS.Platform = process.platform,
): Map<string, string> {
  const staged = new Map<string, string>();
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const header = tokens[i];
    if (!header || !header.startsWith(":")) continue;
    const parts = header.slice(1).split(" ");
    if (parts.length < 5) continue;
    const dstMode = parts[1] ?? "";
    const dstHash = parts[3] ?? "";
    const stagedFingerprint = `${dstMode}:${dstHash}`;
    const statusToken = parts[4] ?? "";
    const rawPath1 = tokens[i + 1];
    if (!rawPath1) continue;
    i++;
    const path1 = rebaseRepoPathToWorkspace(rawPath1, workspacePrefix, platform);
    if (statusToken.startsWith("R") || statusToken.startsWith("C")) {
      const rawPath2 = tokens[i + 1];
      if (rawPath2) {
        const path2 = rebaseRepoPathToWorkspace(rawPath2, workspacePrefix, platform);
        if (path1) staged.set(path1, `SRC:${stagedFingerprint}`);
        if (path2) staged.set(path2, stagedFingerprint);
        i++;
        continue;
      }
    }
    if (path1) staged.set(path1, stagedFingerprint);
  }
  return staged;
}

async function fingerprintWorktreePath(
  workspaceDir: string,
  relPath: string,
  trackFileMode: boolean,
): Promise<string> {
  const fullPath = join(workspaceDir, relPath);
  try {
    const info = await lstat(fullPath);
    if (info.isSymbolicLink()) {
      const target = await readlink(fullPath);
      return `SYM:${createHash("sha256").update(target).digest("hex")}`;
    }
    if (info.isDirectory()) return "DIR";
    if (!info.isFile()) return "OTHER";
    const modeTag = trackFileMode ? ((info.mode & 0o111) !== 0 ? "x:" : "f:") : "";
    if (info.size > MAX_HASH_FILE_BYTES) {
      return `META:${modeTag}${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    }
    const bytes = await readFile(fullPath);
    return `SHA256:${modeTag}${createHash("sha256").update(bytes).digest("hex")}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "DELETED";
    }
    return "UNREADABLE";
  }
}

/**
 * Capture a bounded, read-only workspace snapshot scoped to `workspaceDir`,
 * covering HEAD, staged index blobs, and SHA-256 digests + mode of dirty worktree files.
 */
export async function captureGitWorkspaceSnapshot(
  workspaceDir: string,
  runGit: RunGitCommand = defaultRunGitCommand,
  options: { timeoutMs?: number; platform?: NodeJS.Platform } = {},
): Promise<GitWorkspaceSnapshot | null> {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const captureDeadline = Date.now() + timeoutMs;
  try {
    const topOut = await runGit(workspaceDir, ["rev-parse", "--show-toplevel"], timeoutMs);
    const rawRoot = topOut?.trim();
    if (!rawRoot) return null;

    let repoRoot = rawRoot;
    let canonicalWorkspace = workspaceDir;
    try {
      repoRoot = await realpath(rawRoot);
    } catch {
      /* keep rawRoot if realpath unavailable (e.g. stubbed runGit tests) */
    }
    try {
      canonicalWorkspace = await realpath(workspaceDir);
    } catch {
      /* keep workspaceDir if realpath unavailable */
    }
    const workspacePrefix = computeWorkspacePrefix(repoRoot, canonicalWorkspace, platform);
    if (workspacePrefix === null) return null;
    const scopeArgs = buildLiteralScopeArgs(workspacePrefix);
    const stage2TimeoutMs = Math.max(100, captureDeadline - Date.now());

    const [headOut, statusOut, cachedOut, fileModeOut] = await Promise.all([
      runGit(repoRoot, ["rev-parse", "--verify", "HEAD"], stage2TimeoutMs),
      runGit(repoRoot, ["status", "--porcelain=v1", "-z", "-uall", ...scopeArgs], stage2TimeoutMs),
      runGit(repoRoot, ["diff", "--cached", "--raw", "-z", ...scopeArgs], stage2TimeoutMs),
      runGit(repoRoot, ["config", "--type=bool", "core.filemode"], stage2TimeoutMs),
    ]);
    if (statusOut === null) return null;

    const headSha = headOut?.trim() || null;
    let headState: GitHeadState = headSha ? "commit" : "unavailable";
    if (!headSha) {
      const checkTimeoutMs = Math.max(100, captureDeadline - Date.now());
      const symOut = await runGit(repoRoot, ["symbolic-ref", "--quiet", "HEAD"], checkTimeoutMs);
      const symRef = symOut?.trim();
      if (symRef) {
        const refCheckTimeoutMs = Math.max(100, captureDeadline - Date.now());
        const refOut = await runGit(repoRoot, ["for-each-ref", "--format=%(refname)", symRef], refCheckTimeoutMs);
        if (refOut !== null) {
          const exactExists = refOut.split(/\r?\n/).some(line => line === symRef);
          if (!exactExists) {
            headState = "unborn";
          }
        }
      }
    }
    const indexEvidenceAvailable = cachedOut !== null;
    const fileModeNorm = fileModeOut?.trim().toLowerCase();
    const trackFileMode = fileModeNorm === "true"
      ? true
      : fileModeNorm === "false"
        ? false
        : platform !== "win32";

    const { statuses, truncated: statusTruncated } = parseGitPorcelainZ(
      statusOut,
      MAX_SNAPSHOT_ENTRIES,
      workspacePrefix,
      platform,
    );
    const stagedHashes = cachedOut
      ? parseGitDiffCachedRawZ(cachedOut, workspacePrefix, platform)
      : new Map<string, string>();

    const entries = new Map<string, GitSnapshotEntry>();
    let hashed = 0;
    let hashTruncated = false;
    let incomplete = !indexEvidenceAvailable || headState === "unavailable";

    const paths = new Set<string>([...statuses.keys(), ...stagedHashes.keys()]);
    for (const relPath of paths) {
      const status = statuses.get(relPath) ?? "  ";
      const stagedHash = stagedHashes.get(relPath);
      let worktreeDigest: string;
      if (hashed < MAX_HASHED_FILES) {
        hashed++;
        worktreeDigest = await fingerprintWorktreePath(canonicalWorkspace, relPath, trackFileMode);
        if (worktreeDigest === "UNREADABLE" || worktreeDigest === "DIR") incomplete = true;
      } else {
        hashTruncated = true;
        worktreeDigest = "UNHASHED";
      }
      entries.set(relPath, {
        status,
        ...(stagedHash !== undefined ? { stagedHash } : {}),
        worktreeDigest,
      });
    }

    return {
      repoRoot,
      workspaceDir: canonicalWorkspace,
      workspacePrefix,
      headSha,
      headState,
      indexEvidenceAvailable,
      statusTruncated,
      incomplete,
      entries,
      truncated: statusTruncated || hashTruncated,
    };
  } catch {
    return null;
  }
}

/** Compare pre- and post-delegation snapshots, scoped to the delegated workspace. */
export async function diffGitWorkspaceSnapshots(
  before: GitWorkspaceSnapshot | null,
  after: GitWorkspaceSnapshot | null,
  runGit: RunGitCommand = defaultRunGitCommand,
  maxFiles = MAX_REPORTED_CHANGED_FILES,
  options: { timeoutMs?: number; platform?: NodeJS.Platform } = {},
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

  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const canCompareIndex = before.indexEvidenceAvailable && after.indexEvidenceAvailable;
  let incomplete = before.incomplete || after.incomplete || !canCompareIndex;

  const changed = new Set<string>();
  for (const [path, afterEntry] of after.entries) {
    const beforeEntry = before.entries.get(path);
    if (!beforeEntry) {
      if (!before.statusTruncated) changed.add(path);
      continue;
    }
    const statusChanged = beforeEntry.status !== afterEntry.status;
    const stagedChanged = canCompareIndex && beforeEntry.stagedHash !== afterEntry.stagedHash;
    const beforeKnown = beforeEntry.worktreeDigest !== "UNHASHED" && beforeEntry.worktreeDigest !== "UNREADABLE";
    const afterKnown = afterEntry.worktreeDigest !== "UNHASHED" && afterEntry.worktreeDigest !== "UNREADABLE";
    const bothHashed = beforeKnown
      && afterKnown
      && beforeEntry.worktreeDigest !== "DIR"
      && afterEntry.worktreeDigest !== "DIR";
    const dirTransition = beforeKnown && afterKnown && (beforeEntry.worktreeDigest === "DIR") !== (afterEntry.worktreeDigest === "DIR");
    const digestChanged = dirTransition || (bothHashed && beforeEntry.worktreeDigest !== afterEntry.worktreeDigest);
    if (statusChanged || stagedChanged || digestChanged) {
      changed.add(path);
    }
  }
  for (const path of before.entries.keys()) {
    if (!after.entries.has(path) && !after.statusTruncated) {
      changed.add(path);
    }
  }

  const headStateKnown = before.headState !== "unavailable" && after.headState !== "unavailable";
  if (!headStateKnown) {
    incomplete = true;
  }
  const headChanged = headStateKnown
    ? (before.headSha !== after.headSha || before.headState !== after.headState)
    : false;
  if (headChanged) {
    const scopeArgs = buildLiteralScopeArgs(after.workspacePrefix);
    let diffArgs: string[] | undefined;
    if (before.headState === "commit" && before.headSha && after.headState === "commit" && after.headSha) {
      diffArgs = ["diff", "--name-only", "--no-renames", "-z", before.headSha, after.headSha, ...scopeArgs];
    } else if (before.headState === "unborn" && after.headState === "commit" && after.headSha) {
      diffArgs = [
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "--no-renames",
        "-r",
        "-z",
        emptyTreeOidForCommit(after.headSha),
        after.headSha,
        ...scopeArgs,
      ];
    } else if (before.headState === "commit" && before.headSha && after.headState === "unborn") {
      diffArgs = [
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "--no-renames",
        "-r",
        "-z",
        before.headSha,
        emptyTreeOidForCommit(before.headSha),
        ...scopeArgs,
      ];
    }
    if (diffArgs) {
      const committedOut = await runGit(after.repoRoot, diffArgs, timeoutMs);
      if (committedOut === null) {
        incomplete = true;
      } else {
        for (const rawPath of committedOut.split("\0")) {
          const rebased = rebaseRepoPathToWorkspace(rawPath, after.workspacePrefix, platform);
          if (rebased) changed.add(rebased);
        }
      }
    }
  }

  const sorted = [...changed].sort();
  const snapshotTruncated = before.truncated || after.truncated || incomplete;
  if (sorted.length === 0 && incomplete) {
    return {
      gitRepo: true,
      changedFiles: [],
      changedFilesStatus: "unavailable",
      headChanged,
      snapshotTruncated,
    };
  }
  if (sorted.length > maxFiles || snapshotTruncated) {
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
