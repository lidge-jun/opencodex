import { afterEach, spyOn } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyCodexCliUpdate, type CodexCliApplyDeps } from "../../src/codex/cli-update-apply";
import { allocateCodexCliUpdateGateOwner, beginCodexCliSelectionParentWrite, codexCliUpdateSelectionGate, createCodexCliUpdateFence,
  resetCodexCliSelectionGatesForTests, withCodexCliSelectionParentWriteAsync, type CodexCliUpdateCommitWindow } from "../../src/codex/cli-update-selection-gate";
import { createCodexCliWorkerCommitWindow } from "../../src/codex/cli-update-worker";
import { setAgentsMaxDepth } from "../../src/codex/features";
import { startWindowsCliChild, type WindowsCliChild, type WindowsCliChildPolicy } from "../../src/codex/windows-cli-child";
import { hardenSecretDirAsync } from "../../src/lib/windows-secret-acl";
import type { createWindowsApplyFixtures } from "./codex-cli-windows-apply-fixture";

type Fixtures = ReturnType<typeof createWindowsApplyFixtures>;
type Fixture = Awaited<ReturnType<Fixtures["fixture"]>>;

/** Whether Codex settings can be written, as a process that has just started decides it. */
export function codexSettingsAllowed(): boolean {
  resetCodexCliSelectionGatesForTests();
  const write = beginCodexCliSelectionParentWrite(); write.exit(); return write.entered;
}

/** Saves a setting in a config.toml of its own as the dashboard does, in a process that has just started. Throws while an update blocks it. */
export async function saveCodexSetting(folder: string, depth: number): Promise<string> {
  resetCodexCliSelectionGatesForTests();
  const path = join(folder, "config.toml");
  if (!existsSync(path)) writeFileSync(path, "");
  const result = await withCodexCliSelectionParentWriteAsync(() => setAgentsMaxDepth(depth, path));
  if (!result.ok) throw new Error(result.error);
  return readFileSync(path, "utf8");
}

/** Whole updates as the worker runs them: durable recovery record, real npm and version child, real observers. */
export function createWindowsWholeUpdates(approved: Fixtures["approved"]) {
  const home = process.env.OPENCODEX_HOME;
  afterEach(() => {
    resetCodexCliSelectionGatesForTests();
    if (home === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = home;
  });
  async function update(f: Fixture, deps: Omit<Fixture["deps"], "fetchArtifact"> & Pick<CodexCliApplyDeps, "fetchArtifact" | "startWindowsChild">, change: (child: WindowsCliChild, step: WindowsCliChildPolicy) => void = () => {},
    wrap: (window: CodexCliUpdateCommitWindow) => CodexCliUpdateCommitWindow = window => window) {
    const config = f.deps.inspectionDeps.configDir;
    if (!existsSync(config)) { mkdirSync(config); await hardenSecretDirAsync(config, { required: true }); }
    process.env.OPENCODEX_HOME = config; resetCodexCliSelectionGatesForTests();
    const id = await approved({ ...f, deps: { ...deps, fetchArtifact: f.deps.fetchArtifact } });
    const gate = codexCliUpdateSelectionGate(), fence = createCodexCliUpdateFence(), steps: WindowsCliChildPolicy[] = [];
    const window = createCodexCliWorkerCommitWindow({ gate, fence, requestId: crypto.randomUUID(), owner: allocateCodexCliUpdateGateOwner(gate) });
    const lines: string[] = [], warn = spyOn(console, "warn").mockImplementation((...args) => { lines.push(args.join(" ")); });
    const started = performance.now();
    try {
      const result = await applyCodexCliUpdate(id, { ...deps, commitWindow: wrap(window),
        startWindowsChild(invocation) { steps.push(invocation.policy); const child = (deps.startWindowsChild ?? startWindowsCliChild)(invocation); change(child, invocation.policy); return child; } });
      console.log("whole update: " + Math.round(performance.now() - started) + " ms, " + result.outcome);
      return { result, steps, log: lines.filter(line => line.includes("Codex CLI update")) };
    } finally { warn.mockRestore(); }
  }
  return { update,
    locked: (f: Fixture) => existsSync(join(f.prefix, ".ocx-codex-cli-apply.lock")),
    leftInLock: (f: Fixture) => readdirSync(join(f.prefix, ".ocx-codex-cli-apply.lock")).sort(),
    installed: (f: Fixture) => JSON.parse(readFileSync(join(f.prefix, "node_modules/@openai/codex/package.json"), "utf8")).version };
}
