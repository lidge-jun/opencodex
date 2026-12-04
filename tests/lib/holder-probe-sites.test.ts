import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INIT_PID_NAMESPACE_SCOPE, type ProcessHolderIo } from "../../src/lib/process-holder.mjs";
import { ticketWriterMayLive } from "../../src/local-credentials/generation";
import { acquireDesktopLaunchLease } from "../../src/cli/ensure-desktop-cold-start";
import { readTelemetryState, recordTelemetryEnvOptOut } from "../../src/telemetry/state";
import { repoPath } from "../helpers/repo-root";

// Records that name a process by PID: a probe refused or failed for any reason other than ESRCH is a holder
// that may still run, and a credential ticket that records its writer's identity is told apart from a
// later process given the same PID.
const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const HOLDER = 4242;
const stat = (pid: number, start: number) => `${pid} (p) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0\n`;
const files: Record<string, string> = { "/proc/sys/kernel/random/boot_id": `${BOOT}\n`, [`/proc/${HOLDER}/stat`]: stat(HOLDER, 900) };
const fails = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const io = (kill: ProcessHolderIo["kill"]): ProcessHolderIo => ({ platform: "linux", ownScope: HERE, kill, readProcFile: path => files[path] });

const roots: string[] = [];
let kill: ReturnType<typeof spyOn> | undefined;
afterEach(() => {
  kill?.mockRestore(); kill = undefined;
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "ocx-holder-probes-"));
  roots.push(root);
  return root;
}
/** process.kill fails with `code` for HOLDER and behaves normally otherwise. */
function probeFails(code: string): void {
  const real = process.kill.bind(process);
  kill = spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
    if (pid === HOLDER) throw Object.assign(new Error(code), { code });
    return real(pid, signal as never);
  }) as typeof process.kill);
}

test("a credential ticket that records its writer's identity no longer blocks once its PID names another process", () => {
  expect(ticketWriterMayLive({ id: "t", pid: HOLDER, startTime: `linux:${BOOT}:500`, ownerScope: HERE }, io(fails("EPERM")))).toBe(false);
  expect(ticketWriterMayLive({ id: "t", pid: HOLDER, startTime: `linux:${BOOT}:900`, ownerScope: HERE }, io(fails("EPERM")))).toBe(true);
  expect(ticketWriterMayLive({ id: "t", pid: HOLDER, startTime: `linux:${BOOT}:900`, ownerScope: { ...HERE, pidNamespace: "p".repeat(32) } }, io(fails("ESRCH")))).toBe(true);
  expect(ticketWriterMayLive({ id: "t", pid: HOLDER }, io(fails("ESRCH")))).toBe(false);
  expect(ticketWriterMayLive({ id: "t", pid: HOLDER }, io(fails("EPERM")))).toBe(true);
  expect(ticketWriterMayLive({ id: "t", pid: 4_000_000_000 }, io(fails("ESRCH")))).toBe(true);
});

test("the claim that refuses a runtime start reads tickets through that rule, and new tickets record their writer", () => {
  const source = readFileSync(repoPath("src/local-credentials/generation.ts"), "utf8");
  expect(source).toContain("state.pending.some(t => ticketWriterMayLive(t))");
  expect(source).toContain("pid: process.pid, ...selfHolderIdentity()");
});

test("a desktop launch lease whose holder's probe fails for an unknown reason is still held", () => {
  const dir = scratch();
  writeFileSync(join(dir, "desktop-launch.1.lease"), String(HOLDER));
  probeFails("EIO");
  expect(acquireDesktopLaunchLease(dir, { pid: 7 })).toBeNull();
  kill!.mockRestore(); kill = undefined;
  probeFails("ESRCH");
  expect(acquireDesktopLaunchLease(dir, { pid: 7 })).not.toBeNull();
});

test("a telemetry opt-out owner whose probe fails for an unknown reason keeps its opt-out", () => {
  const dir = scratch();
  recordTelemetryEnvOptOut(dir, Date.UTC(2026, 11, 4), HOLDER);
  probeFails("EIO");
  recordTelemetryEnvOptOut(dir, Date.UTC(2026, 11, 4), 4343);
  expect((readTelemetryState(dir).envOptOutOwners ?? []).map(owner => owner.pid)).toEqual([HOLDER, 4343]);
});

test("past 63 telemetry opt-out owners that may still run, the opt-out stays active on its own instead of dropping one", () => {
  const dir = scratch();
  const real = process.kill.bind(process);
  // Every recorded owner (pids 10000…) may still run: its probe fails with EIO.
  kill = spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
    if (pid >= 10_000 && pid < 10_100) throw Object.assign(new Error("EIO"), { code: "EIO" });
    return real(pid, signal as never);
  }) as typeof process.kill);
  for (let i = 0; i < 64; i++) recordTelemetryEnvOptOut(dir, Date.UTC(2026, 11, 4), 10_000 + i);
  expect(readTelemetryState(dir).envOptOutActiveSince ?? null).toBeNull();
  recordTelemetryEnvOptOut(dir, Date.UTC(2026, 11, 4), 10_064);
  const state = readTelemetryState(dir);
  expect(state.envOptOutOwners).toHaveLength(64);
  expect(state.envOptOutActiveSince).not.toBeNull();
});

test("the other ad-hoc probes treat only ESRCH as gone", () => {
  for (const file of ["src/usage/filter-index.ts", "src/claude/intercept/picker-ca.ts", "src/tray/windows.ts", "src/codex/desktop-app/handoff.ts"]) {
    const source = readFileSync(repoPath(file), "utf8");
    expect(source).toContain("holderPidMayBeAlive(pid)");
    expect(source).not.toMatch(/process\.kill\(pid, 0\)/);
  }
});
