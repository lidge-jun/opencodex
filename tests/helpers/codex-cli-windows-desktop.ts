import * as fs from "node:fs";
import { readFileSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { createWorkerCommitWindow, createCodexCliUpdateFence, allocateCodexCliUpdateGateOwner } from "../../src/codex/cli-update-selection-gate";
import { windowsShimContent } from "../../src/codex/shim-wrapper-write";
import { type createWindowsApplyFixtures, mainRoot, backingRoot, write } from "./codex-cli-windows-apply-fixture";
import { desktopWrappers } from "./codex-cli-windows-prefix";

type Fixture = Awaited<ReturnType<ReturnType<typeof createWindowsApplyFixtures>["fixture"]>>;
const lock = ".ocx-codex-cli-apply.lock";
export function publishFiles(f: Fixture, dir: string) {
  for (const [path, bytes] of Object.entries(f.target.mainFiles)) write(join(dir, mainRoot, path), bytes);
  for (const [path, bytes] of Object.entries(f.target.backingFiles)) write(join(dir, backingRoot, path), bytes);
}
export function desktop(f: Fixture, wrap: boolean) {
  const gate = new SharedArrayBuffer(8), fence = createCodexCliUpdateFence(), { prefix } = f;
  const wrappers = desktopWrappers(prefix);
  for (const { wrapperPath, backupPath } of wrappers) {
    writeFileSync(backupPath, readFileSync(wrapperPath));
    if (wrap) writeFileSync(wrapperPath, windowsShimContent(wrapperPath, backupPath,
      { path: process.execPath, source: "standalone", overrideEnv: "OPENCODEX_BUN_PATH" }));
  }
  const state = join(f.deps.inspectionDeps.configDir, "codex-shim.json");
  if (wrap) writeFileSync(state, JSON.stringify({ platform: "win32", ...wrappers[0], wrappers }));
  const paths = [...(wrap ? [state] : []), ...wrappers.flatMap(w => [w.wrapperPath, w.backupPath])];
  const snapshot = () => paths.map(path => readFileSync(path)), original = snapshot();
  const calls = { installs: 0, probes: 0 }, owner = () => Atomics.load(new Int32Array(gate), 0);
  const version = (root: string) => JSON.parse(readFileSync(join(prefix, root, "package.json"), "utf8")).version;
  const deps = {
    commitWindow: createWorkerCommitWindow({ gate, fence, owner: allocateCodexCliUpdateGateOwner(gate) }),
    install: async ({ args }: { args: readonly string[] }) => {
      calls.installs++;
      const stage = args[args.indexOf("--prefix") + 1]!;
      if (stage !== join(prefix, lock, "stage", "payload")) throw new Error("wrong prefix");
      publishFiles(f, stage);
      for (const w of wrappers) write(join(stage, basename(w.wrapperPath)), readFileSync(w.backupPath));
      return { terminal: true as const, exitCode: 0 };
    },
  };
  return { calls, paths, deps, owner, version, snapshot, original };
}

export const sample = (dir: string, version: string) => {
  for (const path of [mainRoot, backingRoot]) write(join(dir, path, "version"), version);
  const directories = ["node_modules", "node_modules/@openai", mainRoot, backingRoot].map(path => {
    const stats = fs.lstatSync(join(dir, path), { bigint: true });
    return path + ":" + stats.dev + ":" + stats.ino;
  });
  return { files: [], directories, absent: [] };
};
