import { expect, test } from "bun:test";
import { createLinkSupervisor } from "../../src/link/supervisor";
import type { SshChild, SshRunner } from "../../src/link/ssh-runner";
import type { LinkStore } from "../../src/link/store";
import { INIT_PID_NAMESPACE_SCOPE, UNPROVABLE_OWNER_SCOPE } from "../../src/lib/process-holder.mjs";

const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const BOOT_A = "0a1b2c3d-1111-4222-8333-444455556666";
const BOOT_B = "9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff";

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

function start(pidfile: Record<string, unknown>, startTime: (pid: number) => number | null,
  startIdentity: (pid: number) => string | undefined = () => undefined, processAlive?: (pid: number) => boolean | null,
  ownerScope: Record<string, unknown> = HERE) {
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
    readProcessStartIdentity: startIdentity,
    ownerScope: ownerScope as never,
    ...(processAlive ? { processAlive } : {}),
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

test("a one-route pidfile whose process identity cannot be read is not signalled, and kept while its PID lives", async () => {
  const run = start({ version: 1, linkId: LINK.id, pid: 99, argv: ["ssh", "-N"], startTime: 500 }, () => null, () => undefined, () => true);
  expect(run.signalled).toEqual([]);
  expect(run.removed).toEqual([]);
  await stop(run);
  const gone = start({ version: 1, linkId: LINK.id, pid: 99, argv: ["ssh", "-N"], startTime: 500 }, () => null, () => undefined, () => false);
  expect(gone.signalled).toEqual([]);
  expect(gone.removed).toHaveLength(1);
  await stop(gone);
});

test("the recorded one-route process itself is still signalled", async () => {
  const run = start({ version: 1, linkId: LINK.id, pid: 99, argv: ["ssh", "-N"], startTime: 500 }, pid => (pid === 99 ? 500 : 1234));
  expect(run.signalled).toEqual([99]);
  await stop(run);
});

test("a one-route spawn records its child's start time", async () => {
  const run = start({ version: 1, linkId: "lnk_other", pid: 1, argv: [] }, pid => (pid >= 700 ? 4321 : null),
    pid => (pid >= 700 ? `linux:${BOOT_A}:4321` : undefined));
  expect(run.written.at(-1)).toMatchObject({ linkId: LINK.id, pid: 700, startTime: 4321, startIdentity: `linux:${BOOT_A}:4321`, ownerScope: HERE });
  await stop(run);
});

const scoped = (fields: Record<string, unknown>) => ({ version: 1, linkId: LINK.id, pid: 99, argv: ["ssh", "-N"], startTime: 500, ...fields });

test("a pidfile from another PID space is neither signalled nor dropped", async () => {
  const run = start(scoped({ startIdentity: `linux:${BOOT_A}:500`, ownerScope: { ...HERE, pidNamespace: "p".repeat(32) } }),
    () => 500, () => `linux:${BOOT_A}:500`);
  expect(run.signalled).toEqual([]);
  expect(run.removed).toEqual([]);
  await stop(run);
});

test("after a reboot the same pid, argv and start tick do not match the recorded process", async () => {
  const run = start(scoped({ startIdentity: `linux:${BOOT_A}:500`, ownerScope: HERE }), () => 500, () => `linux:${BOOT_B}:500`);
  expect(run.signalled).toEqual([]);
  expect(run.removed).toHaveLength(1);
  await stop(run);
});

test("the recorded process, identified by boot-qualified identity in its own PID space, is signalled", async () => {
  const run = start(scoped({ startIdentity: `linux:${BOOT_A}:500`, ownerScope: HERE }), () => 500,
    pid => (pid === 99 ? `linux:${BOOT_A}:500` : undefined));
  expect(run.signalled).toEqual([99]);
  await stop(run);
});

test("a scoped pidfile without a creation identity is never matched by pid, argv and tick: kept while its pid lives", async () => {
  const run = start(scoped({ ownerScope: HERE }), () => 500, () => `linux:${BOOT_A}:500`, () => true);
  expect(run.signalled).toEqual([]);
  expect(run.removed).toEqual([]);
  await stop(run);
});

test("a scoped pidfile without a creation identity is dropped once its pid is gone in its own PID space", async () => {
  const run = start(scoped({ ownerScope: HERE }), () => null, () => undefined, () => false);
  expect(run.signalled).toEqual([]);
  expect(run.removed).toHaveLength(1);
  await stop(run);
});

test("a spawn whose child identity cannot be read still records its scope, so the pidfile never falls back to tick matching", async () => {
  const run = start({ version: 1, linkId: "lnk_other", pid: 1, argv: [] }, pid => (pid >= 700 ? 4321 : null));
  const written = run.written.at(-1)!;
  expect(written).toMatchObject({ linkId: LINK.id, pid: 700, startTime: 4321, ownerScope: HERE });
  expect(written.startIdentity).toBeUndefined();
  await stop(run);
});

test("a supervisor that cannot prove its PID space writes the unprovable marker, which another supervisor never drops", async () => {
  const blind = { host: "u".repeat(32) };
  const run = start({ version: 1, linkId: "lnk_other", pid: 1, argv: [] }, pid => (pid >= 700 ? 4321 : null),
    pid => (pid >= 700 ? `linux:${BOOT_A}:4321` : undefined), undefined, blind);
  const written = run.written.at(-1)!;
  expect(written).toMatchObject({ linkId: LINK.id, pid: 700, ownerScope: UNPROVABLE_OWNER_SCOPE });
  expect(written.startIdentity).toBeUndefined();
  await stop(run);
  // Read back by any supervisor, the record's PID being unused there releases nothing.
  for (const reader of [HERE, blind]) {
    const later = start(scoped({ ownerScope: { ...UNPROVABLE_OWNER_SCOPE } }), () => null, () => undefined, () => false, reader);
    expect(later.signalled).toEqual([]);
    expect(later.removed).toEqual([]);
    await stop(later);
  }
});
