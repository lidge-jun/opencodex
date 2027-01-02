import { randomUUID } from "node:crypto";
import { lstatSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { nextAtomicTempSequence, syncParentDirectory } from "../config/atomic-write";
import { retryWindowsFileOperation } from "../lib/windows-atomic-replace";
import {
  HubSkillPathError,
  assertNoSymlinkAtPath,
  assertNoSymlinkInChain,
  computeSkillFilesSha256,
  computeSkillTreeSha256,
  ensureSafeDirectoryChain,
  findNearestExistingAncestor,
  normalizeAndValidateSkillFiles,
  readCanonicalSkill,
  stageSkillDirectory,
  swapStagedDirectoryAtomic,
  validateSkillItemId,
  type NormalizedSkillFileEntry,
  type SkillFileEntry,
} from "./skills";
import type { HubReconcileAction, HubTargetState } from "./types";

export interface ProjectSkillOptions {
  readonly skillName: string;
  readonly targetRootDir: string;
  readonly allowedRootDir?: string;
  readonly expectedWrittenSha256?: string | null;
  readonly files?: readonly SkillFileEntry[];
  readonly canonicalSource?: {
    readonly homeDir: string;
    readonly itemId: string;
  };
  readonly onBeforePromoteRename?: (stageDir: string, targetDir: string, backupDir: string | null) => void;
}

export interface SkillProjectionResult {
  readonly skillName: string;
  readonly targetDir: string;
  readonly action: Extract<HubReconcileAction, "create" | "update" | "noop" | "preserve">;
  readonly state: Extract<HubTargetState, "applied" | "drifted" | "foreign">;
  readonly changed: boolean;
  readonly writtenSha256: string | null;
  readonly observedSha256: string | null;
  readonly desiredSha256: string;
  readonly fileCount: number;
  readonly reason: string;
}

export interface RemoveProjectedSkillOptions {
  readonly skillName: string;
  readonly targetRootDir: string;
  readonly allowedRootDir?: string;
  readonly expectedWrittenSha256: string | null;
}

export interface SkillRemovalResult {
  readonly skillName: string;
  readonly targetDir: string;
  readonly action: Extract<HubReconcileAction, "remove" | "noop" | "preserve">;
  readonly state: Extract<HubTargetState, "absent" | "drifted" | "foreign">;
  readonly removed: boolean;
  readonly observedSha256: string | null;
  readonly expectedWrittenSha256: string | null;
  readonly reason: string;
}

export interface SkillTargetObservation {
  readonly targetDir: string;
  readonly exists: boolean;
  readonly observedSha256: string | null;
}

function resolveDesiredEntries(options: ProjectSkillOptions): NormalizedSkillFileEntry[] {
  if (options.files !== undefined) {
    return normalizeAndValidateSkillFiles(options.files);
  }
  if (options.canonicalSource !== undefined) {
    const loaded = readCanonicalSkill(options.canonicalSource.homeDir, options.canonicalSource.itemId);
    if (!loaded) {
      throw new HubSkillPathError(
        "EMPTY_PATH",
        `canonical skill "${options.canonicalSource.itemId}" not found in "${options.canonicalSource.homeDir}"`,
        options.canonicalSource.itemId,
      );
    }
    return [...loaded.entries];
  }
  throw new HubSkillPathError("EMPTY_PATH", "projectSkillToTarget requires either files or canonicalSource");
}

function assertSafeTargetRoot(targetRootDir: string, allowedRootDir?: string): string {
  const resolvedRoot = resolve(targetRootDir);
  if (allowedRootDir !== undefined) {
    ensureSafeDirectoryChain(allowedRootDir, resolvedRoot, 0o755);
    return resolvedRoot;
  }
  const existingAncestor = findNearestExistingAncestor(resolvedRoot);
  assertNoSymlinkAtPath(existingAncestor);
  ensureSafeDirectoryChain(existingAncestor, resolvedRoot, 0o755);
  return resolvedRoot;
}

export function observeProjectedSkill(targetRootDir: string, skillName: string): SkillTargetObservation {
  const safeName = validateSkillItemId(skillName);
  const resolvedRoot = resolve(targetRootDir);
  const targetDir = join(resolvedRoot, safeName);
  if (!assertNoSymlinkAtPath(resolvedRoot)) {
    return { targetDir, exists: false, observedSha256: null };
  }
  assertNoSymlinkInChain(resolvedRoot, targetDir);
  if (!assertNoSymlinkAtPath(targetDir)) {
    return { targetDir, exists: false, observedSha256: null };
  }
  const stat = lstatSync(targetDir);
  if (!stat.isDirectory()) {
    throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `projected skill path is not a directory: "${targetDir}"`, targetDir);
  }
  return {
    targetDir,
    exists: true,
    observedSha256: computeSkillTreeSha256(targetDir),
  };
}

export function projectSkillToTarget(options: ProjectSkillOptions): SkillProjectionResult {
  const safeName = validateSkillItemId(options.skillName);
  const entries = resolveDesiredEntries(options);
  const desiredSha256 = computeSkillFilesSha256(
    entries.map(entry => ({ relativePath: entry.relativePath, content: entry.bytes })),
  );
  const resolvedRoot = assertSafeTargetRoot(options.targetRootDir, options.allowedRootDir);
  const targetDir = join(resolvedRoot, safeName);
  assertNoSymlinkInChain(resolvedRoot, targetDir);

  const expectedWrittenSha256 = options.expectedWrittenSha256 ?? null;
  const exists = assertNoSymlinkAtPath(targetDir);
  let observedSha256: string | null = null;

  if (exists) {
    const stat = lstatSync(targetDir);
    if (!stat.isDirectory()) {
      throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `existing target path is not a directory: "${targetDir}"`, targetDir);
    }
    observedSha256 = computeSkillTreeSha256(targetDir);
    if (expectedWrittenSha256 === null) {
      return {
        skillName: safeName,
        targetDir,
        action: "noop",
        state: "foreign",
        changed: false,
        writtenSha256: null,
        observedSha256,
        desiredSha256,
        fileCount: entries.length,
        reason: "foreign-skill-directory-unowned",
      };
    }
    if (observedSha256 !== expectedWrittenSha256) {
      return {
        skillName: safeName,
        targetDir,
        action: "preserve",
        state: "drifted",
        changed: false,
        writtenSha256: expectedWrittenSha256,
        observedSha256,
        desiredSha256,
        fileCount: entries.length,
        reason: "drifted-skill-directory-preserved",
      };
    }
    if (observedSha256 === desiredSha256) {
      return {
        skillName: safeName,
        targetDir,
        action: "noop",
        state: "applied",
        changed: false,
        writtenSha256: expectedWrittenSha256,
        observedSha256,
        desiredSha256,
        fileCount: entries.length,
        reason: "already-applied",
      };
    }
  }

  const { stageDir, treeSha256 } = stageSkillDirectory(resolvedRoot, safeName, entries);
  swapStagedDirectoryAtomic(stageDir, targetDir, safeName, {
    onBeforePromoteRename: options.onBeforePromoteRename,
  });

  return {
    skillName: safeName,
    targetDir,
    action: exists ? "update" : "create",
    state: "applied",
    changed: true,
    writtenSha256: treeSha256,
    observedSha256: treeSha256,
    desiredSha256: treeSha256,
    fileCount: entries.length,
    reason: exists ? "hash-matched-skill-update" : "atomic-skill-create",
  };
}

export function removeProjectedSkill(options: RemoveProjectedSkillOptions): SkillRemovalResult {
  const safeName = validateSkillItemId(options.skillName);
  const resolvedRoot = resolve(options.targetRootDir);
  const targetDir = join(resolvedRoot, safeName);

  if (options.allowedRootDir !== undefined) {
    assertNoSymlinkInChain(options.allowedRootDir, targetDir);
  } else {
    assertNoSymlinkAtPath(findNearestExistingAncestor(resolvedRoot));
  }

  if (!assertNoSymlinkAtPath(resolvedRoot)) {
    return {
      skillName: safeName,
      targetDir,
      action: "noop",
      state: "absent",
      removed: false,
      observedSha256: null,
      expectedWrittenSha256: options.expectedWrittenSha256,
      reason: "target-root-absent",
    };
  }
  assertNoSymlinkInChain(resolvedRoot, targetDir);
  if (!assertNoSymlinkAtPath(targetDir)) {
    return {
      skillName: safeName,
      targetDir,
      action: "noop",
      state: "absent",
      removed: false,
      observedSha256: null,
      expectedWrittenSha256: options.expectedWrittenSha256,
      reason: "already-absent",
    };
  }

  const stat = lstatSync(targetDir);
  if (!stat.isDirectory()) {
    throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `target skill path is not a directory: "${targetDir}"`, targetDir);
  }
  const observedSha256 = computeSkillTreeSha256(targetDir);

  if (options.expectedWrittenSha256 === null) {
    return {
      skillName: safeName,
      targetDir,
      action: "noop",
      state: "foreign",
      removed: false,
      observedSha256,
      expectedWrittenSha256: null,
      reason: "foreign-skill-directory-preserved",
    };
  }

  if (observedSha256 !== options.expectedWrittenSha256) {
    return {
      skillName: safeName,
      targetDir,
      action: "preserve",
      state: "drifted",
      removed: false,
      observedSha256,
      expectedWrittenSha256: options.expectedWrittenSha256,
      reason: "drifted-skill-directory-preserved",
    };
  }

  const trashDir = join(resolvedRoot, `.ocx-trash.${safeName}.${process.pid}.${nextAtomicTempSequence()}.${randomUUID()}`);
  retryWindowsFileOperation({ run: () => renameSync(targetDir, trashDir) });
  syncParentDirectory(targetDir);
  rmSync(trashDir, { recursive: true, force: true });

  return {
    skillName: safeName,
    targetDir,
    action: "remove",
    state: "absent",
    removed: true,
    observedSha256,
    expectedWrittenSha256: options.expectedWrittenSha256,
    reason: "hash-matched-skill-remove",
  };
}
