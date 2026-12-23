import { accessSync, closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { findExecutableOnPath } from "../remote-control/workspace-executable";

export const CLAUDE_SHIM_MARKER = "# OpenCodex Claude command shim v1";

/** Follow symlinks so aliases of managed wrappers are also recognized. */
function readShimMarker(path: string): boolean | undefined {
  try {
    if (!statSync(path).isFile()) return undefined;
    accessSync(path, constants.X_OK);
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
      // Execute-only native binaries are valid. The shell needs read access to run a shim script.
      if ((error as NodeJS.ErrnoException).code === "EACCES") return false;
      throw error;
    }
    try {
      if (!fstatSync(fd).isFile()) return undefined;
      const prefix = Buffer.alloc(160);
      const count = readSync(fd, prefix, 0, prefix.length, 0);
      return prefix.subarray(0, count).toString().includes(CLAUDE_SHIM_MARKER);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function isClaudeShimExecutable(path: string | null | undefined, platform = process.platform): boolean {
  return supportsClaudeShim(platform) && !!path && readShimMarker(path) === true;
}

export function isNativePosixClaude(path: string): boolean {
  return isAbsolute(path) && readShimMarker(path) === false;
}

export function claudeShimOnPath(): boolean {
  return supportsClaudeShim() && isClaudeShimExecutable(findExecutableOnPath("claude"));
}

export function findNativePosixClaude(path = process.env.PATH ?? "", home = homedir()): string | undefined {
  return [...path.split(delimiter).filter(Boolean).map(dir => resolve(dir, "claude")), join(home, ".local", "bin", "claude")]
    .find(isNativePosixClaude);
}

export function supportsClaudeShim(platform = process.platform): boolean {
  return platform === "darwin" || platform === "linux";
}
