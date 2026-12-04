import { expect, test } from "bun:test";
import { createLinkSupervisor } from "../../src/link/supervisor";
import type { SshChild, SshRunner } from "../../src/link/ssh-runner";
import type { LinkStore } from "../../src/link/store";

// A one-route (Home-initiated, no route list) link left a pidfile behind; its ssh may or may not still run.
const LINK = {
  id: "lnk_0123456789abcdef", alias: "lnk.example", direction: "hub-initiated", hostKeyFingerprint: "SHA256:abcdefghijklmnop",
  tunnelPort: 19002, apiKeyId: "lnk-key", createdAt: "2026-09-25T00:00:00.000Z",
} as const;
const store = (): LinkStore => ({ version: 1, listenerPort: 19001, links: [LINK] });

function runner() {
  const children: Array<{ child: SshChild; exit: (code: number) => void }> = [];
  const value: SshRunner = {
    async run() { return { code: 0, stdout: "", stderr: "" }; },
    spawnTunnel(argv) {
      let exit!: (code: number) => void;
      const exited = new Promise<number>(resolve => { exit = resolve; });
      const child: SshChild = { pid: 700 + children.length, argv: [...argv], exited, stderr: Promise.resolve(""), kill: () => exit(143) };
      children.push({ child, exit });
      return child;
    },
  };
  return { runner: value, children };
}

function start(pidfile: Record<string, unknown>, startTime: (pid: number) => number | null) {
  const fake = runner();
  const signalled: number[] = [];
  const written: Array<Record<string, unknown>> = [];
  const removed: string[] = [];
  const supervisor = createLinkSupervisor({
    readStore: store, runner: fake.runner, pidfileDir: "/tmp/opencodex-link-one-route-test", platform: "linux",
    readPidfile: () => pidfile as never,
    writePidfile: (_path, file) => { written.push(file as unknown as Record<string, unknown>); },
    removePidfile: path => { removed.push(path); },
    readProcessArgv: () => ["ssh", "-N"],
    readProcessStartTime: startTime,
    killProcess: pid => { signalled.push(pid); },
  });
  supervisor.start();
  return { fake, supervisor, signalled, written, removed };
}

async function stop(run: ReturnType<typeof start>) {
  for (const item of run.fake.children) item.exit(143);
  await run.supervisor.stop();
}

test("a one-route pidfile whose PID now names another process is not signalled", async () => {
  const run = start({ version: 1, linkId: LINK.id, pid: 99, argv: ["ssh", "-N"], startTime: 500 }, () => 900);
  expect(run.signalled).toEqual([]);
  expect(run.removed).toHaveLength(1);
  await stop(run);
});

test("a one-route pidfile whose process identity cannot be read is not signalled", async () => {
  const run = start({ version: 1, linkId: LINK.id, pid: 99, argv: ["ssh", "-N"], startTime: 500 }, () => null);
  expect(run.signalled).toEqual([]);
  await stop(run);
});

test("the recorded one-route process itself is still signalled", async () => {
  const run = start({ version: 1, linkId: LINK.id, pid: 99, argv: ["ssh", "-N"], startTime: 500 }, pid => (pid === 99 ? 500 : 1234));
  expect(run.signalled).toEqual([99]);
  await stop(run);
});

test("a one-route spawn records its child's start time", async () => {
  const run = start({ version: 1, linkId: "lnk_other", pid: 1, argv: [] }, pid => (pid >= 700 ? 4321 : null));
  expect(run.written.at(-1)).toMatchObject({ linkId: LINK.id, pid: 700, startTime: 4321 });
  await stop(run);
});
