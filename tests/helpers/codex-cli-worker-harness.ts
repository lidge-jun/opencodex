import { expect } from "bun:test";
import { join } from "node:path";
import { createCodexCliTestRoot } from "./codex-cli-fixture-root";
import { resetCodexCliSelectionGatesForTests } from "../../src/codex/cli-update-selection-gate";
import { removeTreeAfterBackgroundWork } from "./remove-tree";
import { FIXTURE_RELEASE, FIXTURE_CONTROL_WORDS, type FixtureConfiguration } from "./cli-update-fixture-worker";
import type { TrustedNodeLaunchContext } from "../../src/cli/launcher-context";
type Snapshot = TrustedNodeLaunchContext["codexCliInspectionEnv"];
export type RunMessage = {
  type: "run"; requestId: string; jobId: string; operation: "plan" | "apply";
  planId?: string; snapshot: Snapshot; gate: SharedArrayBuffer; fence: SharedArrayBuffer;
  env?: { CODEX_HOME?: string; OPENCODEX_HOME?: string };
};

export function createWorkerHarness() {
  const roots: string[] = [];
  let jobSequence = 0;
  const workers: OwnedWorker[] = [];
  function snapshot(configDir: string): NonNullable<Snapshot> {
    return {
      codexCliPath: join(configDir, "selected", "codex.cmd"),
      path: "", pathExt: ".EXE;.CMD", home: configDir, nodePath: null,
      managerRoots: {}, transportEnv: {}, arch: process.arch, configDir,
    };
  }
  function home() {
    const root = createCodexCliTestRoot("ocx-update-worker-");
    roots.push(root);
    return root;
  }
  // Deadline is only a stuck-fixture watchdog, never a performance threshold:
  // a cold production-worker module import on Windows legitimately takes
  // seconds, so the bound is generous and only failure paths ever reach it.
  // No main-thread Atomics.wait: it would invalidate the responsiveness test.
  async function until(check: () => boolean, label: string): Promise<void> {
    const deadline = performance.now() + 15_000;
    while (!check()) {
      if (performance.now() >= deadline) throw new Error("fixture did not reach " + label);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }
  interface OwnedWorker {
    worker: Worker;
    control: Int32Array;
    runMessages: RunMessage[];
    messages: unknown[];
    terminateCalls: number;
    closed: boolean;
    errors: string[];
    finished: Promise<void>;
    detach(): void;
    release(): void;
  }
  function ownWorker(url: URL, config?: Omit<FixtureConfiguration, "type" | "control">): OwnedWorker {
    const worker = new Worker(url, { type: "module" });
    const control = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * FIXTURE_CONTROL_WORDS));
    let complete!: () => void;
    const finished = new Promise<void>(resolve => { complete = resolve; });
    const owner: OwnedWorker = {
      worker, control, runMessages: [], messages: [], terminateCalls: 0,
      closed: false, errors: [], finished,
      release() { Atomics.store(control, FIXTURE_RELEASE, 1); Atomics.notify(control, FIXTURE_RELEASE); },
      detach() {
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
        worker.removeEventListener("close", onClose);
      },
    };
    const onMessage = (event: MessageEvent) => { owner.messages.push(event.data); };
    const onError = (event: ErrorEvent) => {
      owner.errors.push(event.message);
      event.preventDefault(); // host's own listener still observes the same error
    };
    const onClose = () => { owner.closed = true; complete(); };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.addEventListener("close", onClose);
    const post = worker.postMessage.bind(worker);
    Object.defineProperty(worker, "postMessage", {
      configurable: true,
      value: (...args: Parameters<Worker["postMessage"]>) => {
        const message = args[0] as Partial<RunMessage> | undefined;
        if (message?.type === "run") owner.runMessages.push(message as RunMessage);
        return Reflect.apply(post, worker, args);
      },
    });
    const terminate = worker.terminate.bind(worker);
    Object.defineProperty(worker, "terminate", {
      configurable: true,
      value: (...args: Parameters<Worker["terminate"]>) => {
        owner.terminateCalls++;
        return Reflect.apply(terminate, worker, args);
      },
    });
    workers.push(owner);
    if (config) post({ type: "fixture-config", control: control.buffer, ...config });
    return owner;
  }
  function fixture(config: Omit<FixtureConfiguration, "type" | "control"> = {}) {
    const owner = ownWorker(new URL("./cli-update-fixture-worker.ts", import.meta.url), config);
    const configDir = home(), jobId = "fixture-job-" + (++jobSequence);
    const options = {
      jobId, snapshot: snapshot(configDir),
      env: { CODEX_HOME: join(configDir, "codex"), OPENCODEX_HOME: configDir },
      spawnWorkerFn: (_url: string, _key: string) => owner.worker,
    };
    return { owner, options, jobId, configDir };
  }
  async function joined(owner: OwnedWorker) {
    await until(() => owner.closed, "worker close");
    await owner.finished;
    expect(owner.terminateCalls).toBe(0);
    expect(owner.runMessages).toHaveLength(1);
  }
  async function cleanup() {
    // Release every fixture without terminating a worker that may own native work.
    // Re-queue a worker that misses its close deadline for the next cleanup pass.
    const owned = workers.splice(0);
    const abandoned: OwnedWorker[] = [];
    let firstError: unknown;
    for (const owner of owned) {
      try {
        owner.release();
        if (!owner.closed) {
          // A fixture before its RunMsg may be idle; FIFO close is harmless after run.
          try { owner.worker.postMessage({ type: "fixture-close" }); }
          catch { /* A concurrently closing worker still must emit the close observed below. */ }
        }
        await until(() => owner.closed, "owned worker close during cleanup");
        await owner.finished;
        expect(owner.terminateCalls).toBe(0);
      } catch (error) {
        if (firstError === undefined) firstError = error;
        if (!owner.closed) abandoned.push(owner);
      } finally {
        owner.detach();
      }
    }
    workers.push(...abandoned);
    // Do not erase gate state or remove homes until every owned worker has closed.
    resetCodexCliSelectionGatesForTests();
    for (const root of roots.splice(0)) await removeTreeAfterBackgroundWork(root);
    if (firstError !== undefined) throw firstError;
  }
  return { roots, snapshot, home, until, ownWorker, fixture, joined, cleanup };
}
