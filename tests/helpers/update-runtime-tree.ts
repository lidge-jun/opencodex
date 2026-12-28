import { cpSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { repoPath } from "./repo-root";

/** Runtime files shared by installed-package tests. Each installer owns its dependency layout. */
export function copyUpdateRuntime(root: string): void {
  cpSync(repoPath("bin"), join(root, "bin"), { recursive: true });
  cpSync(repoPath("src"), join(root, "src"), { recursive: true });
  copyProviderData(root);
}

/** Fixtures with an instrumented or partial launcher supply their own bin directory. */
export function linkUpdateSource(root: string): void {
  symlinkSync(repoPath("src"), join(root, "src"), "dir");
  copyProviderData(root);
}

function copyProviderData(root: string): void {
  cpSync(repoPath("data", "providers"), join(root, "data", "providers"), { recursive: true });
}
