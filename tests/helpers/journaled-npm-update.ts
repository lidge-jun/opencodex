import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openLauncherActivation } from "../../src/update/launcher-update-flow.mjs";
import { installedPackageVersion, transactionalNpmUpdate, transactionalNpmUpdateAsync } from "../../src/update/transactional-install.mjs";

type Options = Parameters<typeof transactionalNpmUpdate>[0];

/** For an update that has to end before the swap. */
export const noSwap = { beforeSpawn() {}, swap(): never { throw new Error("the swap was reached"); } };

/** Run an update as the npm launcher does: admitted by a real journal, and cancelled there when nothing was swapped. */
export function journaledNpmUpdate({ journalHome, ...options }: Omit<Options, "activation"> & { journalHome?: string }) {
  const home = journalHome ?? options.packageDir + "-home";
  if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
  const activation = openLauncherActivation({
    home, packageDir: options.packageDir, currentVersion: installedPackageVersion(options.packageDir), targetVersion: options.targetVersion, snapshotRequired: false,
  });
  try {
    const result = transactionalNpmUpdate({ ...options, activation });
    if (!result.ok) activation.abort();
    return result;
  } finally { activation.release(); }
}

/** The same for the prepared package, which the launcher swaps in with the asynchronous transaction. */
export async function journaledNpmUpdateAsync(options: Omit<Parameters<typeof transactionalNpmUpdateAsync>[0], "activation"> & { stateHome: string }) {
  const activation = openLauncherActivation({
    home: options.stateHome, packageDir: options.packageDir, currentVersion: installedPackageVersion(options.packageDir), targetVersion: options.targetVersion, snapshotRequired: false,
  });
  try {
    const result = await transactionalNpmUpdateAsync({ ...options, activation });
    if (!result.ok) activation.abort();
    return result;
  } finally { activation.release(); }
}

let stamped = 0;
/** What an updater without a journal leaves after a successful swap: the new version live, the previous one in a stamped folder. */
export function legacyNpmUpdate(packageDir: string, version: string, writeTree: (dir: string, version: string) => void): string {
  const scope = dirname(packageDir), staged = join(scope, ".ocx-legacy-stage");
  writeTree(staged, version);
  // It unpacks the new version before it names the folder, and no two folders share a name.
  stamped = Math.max(Date.now() + 1, stamped + 1);
  const container = join(scope, ".ocx-backup-" + new Date(stamped).toISOString().replace(/[:.]/g, "-")), backup = join(container, "opencodex");
  mkdirSync(container);
  writeFileSync(join(container, ".ocx-swap.json"), JSON.stringify({ schema: 1, installed: version }));
  renameSync(packageDir, backup);
  renameSync(staged, packageDir);
  return backup;
}
