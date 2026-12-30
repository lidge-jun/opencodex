import { resolveCodexHomeDir } from "../codex/home";
import { executeArchivedCleanup, type ExecuteCleanupOptions } from "./cleanup/execute";
import type { CleanupResult } from "./cleanup/types";
import {
  resetStorageMutationCoordinatorForTests,
  setStorageMutationCoordinatorTestHooks,
  withStorageMutationSlot,
  type StorageMutationCoordinatorTestHooks,
} from "./storage-mutation-coordinator";

type CleanupJobTestHooks = StorageMutationCoordinatorTestHooks;

export function setArchivedCleanupJobTestHooks(hooks: CleanupJobTestHooks | null): void {
  setStorageMutationCoordinatorTestHooks(hooks);
}

export function resetArchivedCleanupJobForTests(): void {
  resetStorageMutationCoordinatorForTests();
}

export async function runArchivedCleanupJob(
  options: ExecuteCleanupOptions,
): Promise<CleanupResult> {
  const codexHome = options.codexHome ?? resolveCodexHomeDir();
  const mode = options.mode;
  const percent = options.percent;
  const result = await withStorageMutationSlot("cleanup", codexHome, () =>
    executeArchivedCleanup(options),
  );
  if (result && typeof result === "object" && "ok" in result && result.ok === false
    && "error" in result && result.error === "storage_mutation_busy") {
    return {
      ok: false,
      mode,
      percent,
      count: 0,
      bytes: 0,
      removedPaths: [],
      error: "storage_mutation_busy",
    };
  }
  return result as CleanupResult;
}
