import { constants } from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, posix, win32 } from "node:path";

export type WorkspaceValidationResult =
  | { ok: true; workspacePath: string; workspaceName: string }
  | { ok: false; code: "invalid_workspace" | "workspace_not_authorized"; message: string };

export interface WorkspaceFs {
  realpath(path: string): Promise<string>;
  isDirectory(path: string): Promise<boolean>;
}

const defaultWorkspaceFs: WorkspaceFs = {
  realpath: target => realpath(target),
  isDirectory: async target => {
    try {
      return (await stat(target)).isDirectory();
    } catch {
      return false;
    }
  },
};

function hasControlChars(value: string): boolean {
  return /[\x00-\x1f\x7f]/.test(value);
}

/** Check whether a canonical path is a filesystem root (e.g. `/`, `C:\`, or `\\server\share\`). */
export function isFilesystemRoot(resolvedPath: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathImpl = platform === "win32" ? win32 : posix;
  const normalized = pathImpl.resolve(resolvedPath);
  return pathImpl.parse(normalized).root === normalized;
}

/**
 * Determine whether `target` equals or sits inside `root`.
 * On Windows, comparisons are case-insensitive and reject cross-drive relative paths.
 */
export function isPathWithinRoot(
  target: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathImpl = platform === "win32" ? win32 : posix;
  const normTarget = pathImpl.resolve(target);
  const normRoot = pathImpl.resolve(root);
  const cmpTarget = platform === "win32" ? normTarget.toLowerCase() : normTarget;
  const cmpRoot = platform === "win32" ? normRoot.toLowerCase() : normRoot;
  if (cmpTarget === cmpRoot) return true;
  const rel = pathImpl.relative(cmpRoot, cmpTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel);
}

/** Both arguments must be canonical directory paths. */
export function overlapsConfigHome(workspace: string, home: string, platform = process.platform): boolean {
  return isPathWithinRoot(workspace, home, platform) || isPathWithinRoot(home, workspace, platform);
}

export interface ValidateAuthorizedWorkspaceOptions {
  configDir: string;
  platform?: NodeJS.Platform;
  fs?: WorkspaceFs;
}

/**
 * Validate and canonicalize a requested workspace path against the explicit allowlist.
 * Resolves symlinks and Windows NTFS junctions before checking containment, and refuses
 * filesystem roots and directories that overlap OpenCodex's configuration home.
 */
export async function validateAuthorizedWorkspace(
  requestedPath: string,
  allowedWorkspaces: readonly string[],
  options: ValidateAuthorizedWorkspaceOptions,
): Promise<WorkspaceValidationResult> {
  const platform = options.platform ?? process.platform;
  const fs = options.fs ?? defaultWorkspaceFs;
  if (typeof requestedPath !== "string" || !requestedPath.trim() || hasControlChars(requestedPath)) {
    return { ok: false, code: "invalid_workspace", message: "Workspace path must be a non-empty valid path." };
  }
  const trimmed = requestedPath.trim();
  const pathImpl = platform === "win32" ? win32 : posix;
  if (!pathImpl.isAbsolute(trimmed) && !isAbsolute(trimmed)) {
    return { ok: false, code: "invalid_workspace", message: "Workspace path must be absolute." };
  }
  if (!allowedWorkspaces.length) {
    return {
      ok: false,
      code: "workspace_not_authorized",
      message: "No authorized workspaces are configured. Add an allowed workspace with `ocx agy-task enable --workspace <path>`.",
    };
  }

  let resolvedTarget: string;
  try {
    resolvedTarget = await fs.realpath(trimmed);
  } catch {
    return { ok: false, code: "invalid_workspace", message: "The requested workspace directory does not exist or cannot be accessed." };
  }
  if (!(await fs.isDirectory(resolvedTarget))) {
    return { ok: false, code: "invalid_workspace", message: "The requested workspace path is not a directory." };
  }
  if (isFilesystemRoot(resolvedTarget, platform)) {
    return { ok: false, code: "workspace_not_authorized", message: "Delegating a filesystem root is not permitted." };
  }

  let resolvedConfigDir: string;
  try {
    resolvedConfigDir = await fs.realpath(options.configDir);
  } catch {
    resolvedConfigDir = pathImpl.resolve(options.configDir);
  }
  if (overlapsConfigHome(resolvedTarget, resolvedConfigDir, platform)) {
    return { ok: false, code: "workspace_not_authorized", message: "Choose a workspace separate from the OpenCodex configuration directory." };
  }

  for (const rawAllowed of allowedWorkspaces) {
    if (!rawAllowed || hasControlChars(rawAllowed)) continue;
    let resolvedAllowed: string;
    try {
      resolvedAllowed = await fs.realpath(rawAllowed);
    } catch {
      continue;
    }
    if (!(await fs.isDirectory(resolvedAllowed))) continue;
    if (isFilesystemRoot(resolvedAllowed, platform)) continue;
    if (overlapsConfigHome(resolvedAllowed, resolvedConfigDir, platform)) continue;
    if (isPathWithinRoot(resolvedTarget, resolvedAllowed, platform)) {
      const name = pathImpl.basename(resolvedTarget) || "workspace";
      return { ok: true, workspacePath: resolvedTarget, workspaceName: name };
    }
  }

  return {
    ok: false,
    code: "workspace_not_authorized",
    message: "The requested workspace is outside the configured allowedWorkspaces list.",
  };
}

export interface PinnedWorkspaceHandle {
  identity: { dev: number; ino: number };
  close: () => Promise<void>;
}

/**
 * Pin a validated canonical workspace directory immediately before spawning a child process
 * so symlink/junction replacement between validation and launch can be detected.
 */
export async function pinWorkspaceBeforeSpawn(
  workspacePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: true; pinned: PinnedWorkspaceHandle } | { ok: false; message: string }> {
  let handle: FileHandle | undefined;
  try {
    const preStat = await lstat(workspacePath);
    if (!preStat.isDirectory() || preStat.isSymbolicLink()) {
      return { ok: false, message: "Workspace target is no longer a real directory." };
    }
    if (platform !== "win32") {
      handle = await open(workspacePath, constants.O_RDONLY | constants.O_DIRECTORY);
    }
    const identity = { dev: preStat.dev, ino: preStat.ino };
    return {
      ok: true,
      pinned: {
        identity,
        close: async () => {
          await handle?.close().catch(() => { /* ignore */ });
          handle = undefined;
        },
      },
    };
  } catch {
    await handle?.close().catch(() => { /* ignore */ });
    return { ok: false, message: "Workspace target could not be pinned before launch." };
  }
}

/** Confirm the workspace path still resolves to the same real directory identity after spawn. */
export async function verifyPinnedWorkspaceAfterSpawn(
  workspacePath: string,
  identity: { dev: number; ino: number },
): Promise<boolean> {
  try {
    const [postStat, postReal] = await Promise.all([
      lstat(workspacePath),
      realpath(workspacePath),
    ]);
    return postStat.isDirectory()
      && !postStat.isSymbolicLink()
      && postStat.dev === identity.dev
      && postStat.ino === identity.ino
      && postReal === workspacePath;
  } catch {
    return false;
  }
}
