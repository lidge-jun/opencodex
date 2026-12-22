import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { clientTunnelPidfilePath, reapOrphanTunnel } from "../../src/client/link-tunnel";
import { INIT_PID_NAMESPACE_SCOPE, type ProcessHolderIo } from "../../src/lib/process-holder.mjs";

// A Child's leftover client-tunnel.pid whose owner recorded its creation identity and PID space.
const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const OWNER = 4242, TUNNEL = 30000;
const ARGV = ["ssh", "-N", "-L", "127.0.0.1:19002:127.0.0.1:19001", "--", "home.example.test"];
const stat = (pid: number, start: number) => `${pid} (p) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0\n`;
const files: Record<string, string> = { "/proc/sys/kernel/random/boot_id": `${BOOT}\n`, [`/proc/${OWNER}/stat`]: stat(OWNER, 900) };
const eperm = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

async function reap(record: Record<string, unknown>, options: { argv?: readonly string[] | null; ownerKill?: ProcessHolderIo["kill"] } = {}) {
  const configDir = mkdtempSync(join(tmpdir(), "ocx-client-tunnel-owner-"));
  roots.push(configDir);
  const path = clientTunnelPidfilePath(configDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, linkId: "lnk_0123456789abcdef", pid: TUNNEL, argv: ARGV, ownerPid: OWNER, startTime: "777", ...record }));
  const signals: string[] = [];
  let tunnelAlive = true;
  const result = await reapOrphanTunnel({
    configDir, platform: "linux",
    readProcessArgv: () => (options.argv === undefined ? ARGV : options.argv),
    readProcessStartTime: () => "777",
    isAlive: pid => (pid === TUNNEL ? tunnelAlive : true),
    signal: (_pid, signal) => { signals.push(signal); tunnelAlive = false; },
    sleep: async () => {},
    holder: { platform: "linux", ownScope: HERE, kill: options.ownerKill ?? eperm, readProcFile: file => files[file] },
  });
  return { result, signals, kept: existsSync(path) };
}

test("an orphan whose owner's PID now names another process is reaped, even when that PID cannot be signalled", async () => {
  const run = await reap({ ownerStartTime: `linux:${BOOT}:500`, ownerScope: HERE });
  expect(run.result).toEqual({ tunnel: "reaped" });
  expect(run.signals).toEqual(["SIGTERM"]);
});

test("a tunnel whose recorded owner still runs is owned and left alone", async () => {
  const run = await reap({ ownerStartTime: `linux:${BOOT}:900`, ownerScope: HERE });
  expect(run.result).toEqual({ tunnel: "owned", pid: TUNNEL });
  expect(run.signals).toEqual([]);
});

test("a pidfile from another PID space is never signalled or removed", async () => {
  for (const ownerKill of [eperm, () => { throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); }]) {
    const run = await reap({ ownerStartTime: `linux:${BOOT}:500`, ownerScope: { ...HERE, pidNamespace: "p".repeat(32) } }, { ownerKill });
    expect(run.result.tunnel).not.toBe("reaped");
    expect(run.result.tunnel).not.toBe("absent");
    expect(run.signals).toEqual([]);
    expect(run.kept).toBe(true);
  }
});

test("a live tunnel whose argv cannot be read is not taken as gone", async () => {
  const run = await reap({ ownerStartTime: `linux:${BOOT}:500`, ownerScope: HERE }, { argv: null });
  expect(run.result).toEqual({ tunnel: "unresolved", pid: TUNNEL });
  expect(run.kept).toBe(true);
});
