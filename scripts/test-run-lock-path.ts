import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import type { UserIdentity } from "../src/codex/convergence-types";
import { resolveEffectiveUserIdentity, resolveEffectiveUserRuntimeRoot } from "../src/codex/user-identity";
import { hardenSecretDir } from "../src/lib/windows-secret-acl";

export const TEST_RUN_ID_ENV = "OCX_TEST_RUN_ID";
export const TEST_RUN_LOCK_PATH_ENV = "OCX_TEST_RUN_LOCK_PATH";
export const TEST_RUN_LOCK_TOKEN_ENV = "OCX_TEST_RUN_LOCK_TOKEN";
export const TEST_RUN_NO_QUEUE_ENV = "OCX_TEST_NO_QUEUE";
const POSIX_PRIVATE_MODE = 0o700;

interface RuntimeDirectoryEntry {
  uid: number;
  mode: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface TestRunRuntimeFileSystem {
  lstatSync(path: string): RuntimeDirectoryEntry;
  mkdirSync(path: string, options: { mode?: number; recursive?: boolean }): void;
  accessSync(path: string, mode: number): void;
}

export interface ResolveDefaultTestRunLockPathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  tempDir?: string;
  hostName?: string;
  fileSystem?: TestRunRuntimeFileSystem;
  resolveIdentity?: () => UserIdentity;
  resolveRuntimeRoot?: (identity: Extract<UserIdentity, { platform: "win32" }>) => string;
  hardenWindowsDirectory?: (path: string) => void;
}

const runtimeFileSystem: TestRunRuntimeFileSystem = {
  lstatSync,
  mkdirSync(path, options) { mkdirSync(path, options); },
  accessSync,
};

export interface ResolveInheritedTestRunLockOptions {
  wrappedRunId?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hostName?: string;
}

export interface InheritedTestRunLock {
  lockPath: string;
  ownerToken: string;
}

export interface ResolveWrappedTestRunLockPathOptions {
  env?: NodeJS.ProcessEnv;
  resolve?: (options: ResolveDefaultTestRunLockPathOptions) => string;
}

export function errorCode(error: unknown): string {
  if (!error || typeof error !== "object" || !("code" in error)) return "unknown error";
  return String((error as { code?: unknown }).code ?? "unknown error");
}

function inspectRuntimeDirectory(options: {
  path: string;
  fileSystem: TestRunRuntimeFileSystem;
  expectedUid?: number;
  requirePrivateMode?: boolean;
  allowMissing?: boolean;
}): string | null {
  let entry: RuntimeDirectoryEntry;
  try {
    entry = options.fileSystem.lstatSync(options.path);
  } catch (error) {
    if (options.allowMissing && errorCode(error) === "ENOENT") return null;
    return `cannot be inspected (${errorCode(error)})`;
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) return "is not a real directory";
  if (options.expectedUid !== undefined && entry.uid !== options.expectedUid) {
    return "is not owned by the current uid";
  }
  if (options.requirePrivateMode && (entry.mode & 0o777) !== POSIX_PRIVATE_MODE) {
    return "does not have mode 0700";
  }
  try {
    options.fileSystem.accessSync(options.path, constants.W_OK | constants.X_OK);
  } catch (error) {
    return `is not writable/searchable (${errorCode(error)})`;
  }
  return null;
}

function machineDiscriminator(hostName: string): string {
  const normalized = hostName.trim().toLowerCase();
  if (!normalized) throw new Error("the OS hostname is empty");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

// Only wrapped Windows workers may inherit a host-specific lock path. The wrapper validates its directory.
export function resolveInheritedTestRunLock(
  options: ResolveInheritedTestRunLockOptions,
): InheritedTestRunLock | undefined {
  if (!options.wrappedRunId) return undefined;
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return undefined;
  if (options.env?.[TEST_RUN_NO_QUEUE_ENV] === "1") return undefined;
  const candidate = options.env?.[TEST_RUN_LOCK_PATH_ENV]?.trim();
  const ownerToken = options.env?.[TEST_RUN_LOCK_TOKEN_ENV]?.trim();
  if (!candidate || !ownerToken) {
    throw new Error("The wrapped Bun test lock capability is incomplete; refusing inherited lock access.");
  }

  const expectedName = `opencodex-bun-test-${machineDiscriminator(options.hostName ?? hostname())}.lock`;
  if (
    !win32.isAbsolute(candidate)
    || win32.basename(candidate) !== expectedName
    || win32.basename(win32.dirname(candidate)) !== "bun-test-locks"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ownerToken)
  ) {
    throw new Error("The wrapped Bun test lock capability is invalid; refusing inherited lock access.");
  }
  return { lockPath: candidate, ownerToken };
}

/** Resolve once in the wrapper, preserving the no-queue escape hatch as a true no-op. */
export function resolveWrappedTestRunLockPath(
  options: ResolveWrappedTestRunLockPathOptions = {},
): string | undefined {
  const env = options.env ?? process.env;
  if (env[TEST_RUN_NO_QUEUE_ENV] === "1") return undefined;
  return (options.resolve ?? resolveDefaultTestRunLockPath)({ env });
}

// Windows isolates by effective SID and ACL. POSIX requires a private, owner-checked directory.
// The host digest prevents PID checks from reclaiming locks on another machine.
export function resolveDefaultTestRunLockPath(
  options: ResolveDefaultTestRunLockPathOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const tempDir = options.tempDir ?? tmpdir();
  const fileSystem = options.fileSystem ?? runtimeFileSystem;
  let discriminator: string;
  try {
    discriminator = machineDiscriminator(options.hostName ?? hostname());
  } catch (cause) {
    throw new Error(
      "Cannot resolve a safe user-scoped Bun test lock: the machine identity is unavailable.",
      { cause },
    );
  }

  if (platform === "win32") {
    let identity: UserIdentity;
    try {
      identity = (options.resolveIdentity ?? resolveEffectiveUserIdentity)();
    } catch (cause) {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the Windows effective identity is unavailable.",
        { cause },
      );
    }
    if (identity.platform !== "win32") {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the effective identity does not match Windows.",
      );
    }

    let runtimeRoot: string;
    try {
      runtimeRoot = (options.resolveRuntimeRoot ?? resolveEffectiveUserRuntimeRoot)(identity);
    } catch (cause) {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the Windows effective-user runtime is unavailable.",
        { cause },
      );
    }
    if (!win32.isAbsolute(runtimeRoot)) {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the Windows effective-user runtime path is not absolute.",
      );
    }

    const lockRoot = win32.join(runtimeRoot, "bun-test-locks");
    const issueBeforeCreate = inspectRuntimeDirectory({
      path: lockRoot,
      fileSystem,
      allowMissing: true,
    });
    if (issueBeforeCreate) {
      throw new Error(
        `Cannot resolve a safe user-scoped Bun test lock: the Windows lock directory ${issueBeforeCreate}.`,
      );
    }

    try {
      fileSystem.mkdirSync(lockRoot, { recursive: true });
    } catch (cause) {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the Windows lock directory cannot be created.",
        { cause },
      );
    }
    const issueBeforeHardening = inspectRuntimeDirectory({ path: lockRoot, fileSystem });
    if (issueBeforeHardening) {
      throw new Error(
        `Cannot resolve a safe user-scoped Bun test lock: the Windows lock directory ${issueBeforeHardening}.`,
      );
    }
    try {
      const harden = options.hardenWindowsDirectory
        ?? ((path: string) => {
          if (!hardenSecretDir(path, { required: true }).ok) {
            throw new Error("required ACL hardening did not complete");
          }
        });
      harden(lockRoot);
    } catch (cause) {
      throw new Error(
        "Cannot resolve a safe user-scoped Bun test lock: the Windows lock directory cannot be secured.",
        { cause },
      );
    }

    const issueAfterHardening = inspectRuntimeDirectory({ path: lockRoot, fileSystem });
    if (issueAfterHardening) {
      throw new Error(
        `Cannot resolve a safe user-scoped Bun test lock: the Windows lock directory ${issueAfterHardening}.`,
      );
    }
    return win32.join(lockRoot, `opencodex-bun-test-${discriminator}.lock`);
  }

  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  if (!Number.isInteger(uid) || (uid ?? -1) < 0) {
    throw new Error(
      "Cannot resolve a safe user-scoped Bun test lock: the current POSIX uid is unavailable.",
    );
  }

  const failures: string[] = [];
  const xdgRuntimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntimeDir) {
    if (!posix.isAbsolute(xdgRuntimeDir)) {
      failures.push("XDG_RUNTIME_DIR is not absolute");
    } else {
      const issue = inspectRuntimeDirectory({
        path: xdgRuntimeDir,
        fileSystem,
        expectedUid: uid,
        requirePrivateMode: true,
      });
      if (!issue) return posix.join(xdgRuntimeDir, `opencodex-bun-test-${discriminator}.lock`);
      failures.push(`XDG_RUNTIME_DIR ${issue}`);
    }
  }

  if (!posix.isAbsolute(tempDir)) {
    failures.push("the OS temporary directory is not absolute");
  } else {
    const fallback = posix.join(tempDir, `opencodex-test-runtime-${uid}`);
    try {
      fileSystem.mkdirSync(fallback, { mode: POSIX_PRIVATE_MODE });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        failures.push(`the temporary UID runtime directory cannot be created (${errorCode(error)})`);
      }
    }
    if (!failures.some(failure => failure.startsWith("the temporary UID runtime directory cannot be created"))) {
      const issue = inspectRuntimeDirectory({
        path: fallback,
        fileSystem,
        expectedUid: uid,
        requirePrivateMode: true,
      });
      if (!issue) return posix.join(fallback, `opencodex-bun-test-${discriminator}.lock`);
      failures.push(`the temporary UID runtime directory ${issue}`);
    }
  }

  throw new Error(
    "Cannot resolve a safe user-scoped Bun test lock. "
      + "Ensure XDG_RUNTIME_DIR is an existing writable mode-0700 directory owned by the current uid, "
      + `or make the OS temporary directory usable for a mode-0700 UID runtime (${failures.join("; ")}).`,
  );
}
