import { constants, cpSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { repoPath } from "./repo-root";

/** Runtime files shared by installed-package tests. Each installer owns its dependency layout. */
export function copyUpdateRuntime(root: string): void {
  cpSync(repoPath("bin"), join(root, "bin"), { recursive: true });
  cpSync(repoPath("src"), join(root, "src"), { recursive: true });
  copyProviderData(root);
}

/**
 * The production dependencies as npm installs them, inside the package. An update refuses a new version whose
 * dependencies are links that leave it. Clones where the disk can, because Bun alone has 130 MB. Hard links would
 * change the shared files' times below a running check.
 */
export function copyRuntimeDependencies(root: string): void {
  const seen = new Set<string>();
  const copy = (name: string) => {
    const source = repoPath("node_modules", name);
    if (seen.has(name) || !existsSync(source)) return;
    seen.add(name);
    cpSync(source, join(root, "node_modules", name), { recursive: true, mode: constants.COPYFILE_FICLONE, filter: path => !basename(path).startsWith("bunx") });
    follow(join(source, "package.json"));
  };
  const follow = (manifest: string) => {
    const { dependencies = {}, optionalDependencies = {} } = JSON.parse(readFileSync(manifest, "utf8"));
    for (const name of Object.keys({ ...dependencies, ...optionalDependencies })) copy(name);
  };
  follow(repoPath("package.json"));
}

/** Fixtures with an instrumented or partial launcher supply their own bin directory. */
export function linkUpdateSource(root: string): void {
  symlinkSync(repoPath("src"), join(root, "src"), "dir");
  copyProviderData(root);
}

function copyProviderData(root: string): void {
  cpSync(repoPath("data", "providers"), join(root, "data", "providers"), { recursive: true });
}
