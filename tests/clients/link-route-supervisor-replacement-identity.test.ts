import { afterEach, expect, test } from "bun:test";
import { createLinkSupervisor, type LinkSupervisor, type Pidfile } from "../../src/link/supervisor";
import type { SshChild, SshRunner } from "../../src/link/ssh-runner";
import type { LinkStore } from "../../src/link/store";
import { INIT_PID_NAMESPACE_SCOPE } from "../../src/lib/process-holder.mjs";

// A multi-route link blocked by an earlier tunnel's pidfile, which an owner in another PID space then
// replaces with a record naming the same pid, argv, start tick and creation identity.
const LINK = "lnk_0123456789abcdef";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const ELSEWHERE = { ...HERE, pidNamespace: "p".repeat(32) };
const BOOT_A = "0a1b2c3d-1111-4222-8333-444455556666";
const ARGV = ["ssh", "-N", "old"];
const store: LinkStore = {
  version: 1, listenerPort: 19001,
  links: [{
    id: LINK, alias: "pen-alpha", direction: "hub-initiated", hostKeyFingerprint: "SHA256:abcdefghijklmnop",
    tunnelPort: 19002, apiKeyId: "link-key", createdAt: "2026-11-01T00:00:00.000Z", remotePlatform: "posix", routes: ["alpha-lan", "pen-alpha"],
  }],
};

async function flush(): Promise<void> {
  for (let i = 0; i < 60; i += 1) await Promise.resolve();
}

const live: LinkSupervisor[] = [];
afterEach(async () => { for (const supervisor of live.splice(0)) await supervisor.stop(); });

function harness(initial: Pidfile) {
  let file = initial;
  let originalAlive = true;
  let tick: () => void = () => {};
  let now = 0;
  const probes: string[] = [];
  const kills: number[] = [];
  const removed: string[] = [];
  const runner: SshRunner = {
    run(argv) {
      if (argv[1] === "-V") return Promise.resolve({ code: 0, stdout: "", stderr: "OpenSSH_9.6p1 Ubuntu-3ubuntu13, OpenSSL 3.0.13" });
      if ((argv.at(-1) ?? "").includes("ocx-link-probe")) probes.push(argv.join(" "));
      return new Promise(() => {});
    },
    spawnTunnel(argv) {
      const child: SshChild = { pid: 900, argv: [...argv], exited: new Promise(() => {}), stderr: Promise.resolve(""), kill: () => {} };
      return child;
    },
  };
  // Pid 4242 here names the original tunnel until it exits; nothing local names it afterwards.
  const supervisor = createLinkSupervisor({
    readStore: () => store, runner, now: () => now, random: () => 0.5, platform: "linux",
    readPidfile: () => file, writePidfile: () => {}, removePidfile: path => { removed.push(path); },
    readProcessArgv: pid => (pid === 4242 && originalAlive ? ARGV : null),
    readProcessStartTime: pid => (pid === 4242 && originalAlive ? 777 : null),
    readProcessStartIdentity: pid => (pid === 4242 && originalAlive ? `linux:${BOOT_A}:777` : undefined),
    processAlive: pid => pid === 4242 && originalAlive,
    ownerScope: HERE,
    killProcess: pid => { kills.push(pid); },
    setTimer: callback => { tick = callback; return 1 as unknown as ReturnType<typeof setInterval>; },
    clearTimer: () => {},
    sshCapture: () => null,
    warn: () => {},
  });
  live.push(supervisor);
  supervisor.start();
  return {
    probes, kills, removed,
    replace: (next: Pidfile) => { file = next; },
    exitOriginal: () => { originalAlive = false; },
    advance: async (ms: number) => { now += ms; tick(); await flush(); },
    orphan: () => (supervisor.status()[0] as { orphan?: string }).orphan,
  };
}

const original: Pidfile = { version: 1, linkId: LINK, pid: 4242, argv: ARGV, startTime: 777, startIdentity: `linux:${BOOT_A}:777`, ownerScope: HERE };

test("a replacement identical but for its PID space keeps the link blocked after the original exits", async () => {
  const h = harness(original);
  await flush();
  await h.advance(1_000);
  expect(h.kills).toEqual([4242]);
  h.replace({ ...original, ownerScope: ELSEWHERE });
  await h.advance(1_000);
  h.exitOriginal();
  await h.advance(1_000);
  await h.advance(1_000);
  expect(h.orphan()).toBe("orphan-unverified");
  expect(h.removed).toEqual([]);
  expect(h.probes).toEqual([]);
  expect(h.kills).toEqual([4242]);
});
