import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectUpdateMarker } from "../../src/update/sync-update-mutex.mjs";
import { createOrchestratedChildSession } from "../../src/update/orchestrated-session.mjs";
import { INIT_PID_NAMESPACE_SCOPE, UNPROVABLE_OWNER_SCOPE, type ProcessHolderIo } from "../../src/lib/process-holder.mjs";

// update-orchestrated.json names its worker and installer by creation identity from this version on.
const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const fixturePid = (pid: number) => (pid === process.pid ? pid + 2 : pid);
const WORKER = fixturePid(4242), INSTALLER = fixturePid(5151);
const stat = (pid: number, start: number) => `${pid} (p) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0\n`;
const files: Record<string, string> = {
  "/proc/sys/kernel/random/boot_id": `${BOOT}\n`,
  [`/proc/${process.pid}/stat`]: stat(process.pid, 300),
  [`/proc/${WORKER}/stat`]: stat(WORKER, 900),
  [`/proc/${INSTALLER}/stat`]: stat(INSTALLER, 1200),
};
const fails = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const io = (kill: ProcessHolderIo["kill"]): ProcessHolderIo => ({ platform: "linux", ownScope: HERE, kill, readProcFile: path => files[path] });
const start = (ticks: number) => `linux:${BOOT}:${ticks}`;

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });
function home(marker?: Record<string, unknown>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-update-marker-")));
  roots.push(root);
  if (marker) writeFileSync(join(root, "update-orchestrated.json"), JSON.stringify(marker));
  return root;
}
const mutating = (fields: Record<string, unknown>) => ({ pid: WORKER, phase: "mutating", startedAt: 100, ...fields });

test("a worker whose PID now names another process no longer fences, even when it cannot be signalled", () => {
  expect(inspectUpdateMarker(home(mutating({ startTime: start(500), ownerScope: HERE })), { platform: "linux", holder: io(fails("EPERM")) })).toBe("free");
  expect(inspectUpdateMarker(home(mutating({ startTime: start(900), ownerScope: HERE })), { platform: "linux", holder: io(fails("EPERM")) })).toBe("active");
});

test("an installer whose PID names another process no longer fences; a live process group still does", () => {
  const installed = { phase: "installed", startTime: start(900), ownerScope: HERE, installerPid: INSTALLER, installerStartTime: start(1100) };
  expect(inspectUpdateMarker(home(mutating(installed)), { platform: "linux", holder: io(fails("EPERM")), signal: fails("ESRCH") })).toBe("free");
  expect(inspectUpdateMarker(home(mutating({ ...installed, installerPgid: INSTALLER })), {
    platform: "linux", holder: io(fails("EPERM")), signal: id => { if (id > 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" }); return true; },
  })).toBe("active");
  expect(inspectUpdateMarker(home(mutating({ ...installed, installerStartTime: start(1200) })), { platform: "linux", holder: io(fails("EPERM")) })).toBe("active");
});

test("a marker from another PID space or an unprovable writer is not released by ESRCH here", () => {
  const foreign = mutating({ startTime: start(900), ownerScope: { ...HERE, pidNamespace: "p".repeat(32) } });
  expect(inspectUpdateMarker(home(foreign), { platform: "linux", holder: io(fails("ESRCH")) })).toBe("unknown");
  expect(inspectUpdateMarker(home(mutating({ ownerScope: { ...UNPROVABLE_OWNER_SCOPE } })), { platform: "linux", holder: io(fails("ESRCH")) })).toBe("unknown");
  expect(inspectUpdateMarker(home(mutating({ startTime: start(900), ownerScope: HERE })), { platform: "linux", holder: io(fails("ESRCH")) })).toBe("free");
});

test("a malformed identity field is unknown, and an older marker keeps its probe rule", () => {
  expect(inspectUpdateMarker(home(mutating({ startTime: 7, ownerScope: HERE })), { platform: "linux", holder: io(fails("ESRCH")) })).toBe("unknown");
  expect(inspectUpdateMarker(home(mutating({})), { signal: fails("EPERM") })).toBe("unknown");
  expect(inspectUpdateMarker(home(mutating({})), { signal: fails("ESRCH") })).toBe("free");
});

test("a failed Windows marker that names its installer by host scope alone is judged on that installer (#9704)", () => {
  // The reported shape: terminal phase, host-only scope, installer PID without a creation identity.
  const WINDOWS_HOST = { host: "w".repeat(32) };
  const marker = { pid: WORKER, phase: "failed", startedAt: 1_000, ownerScope: WINDOWS_HOST, installerPid: INSTALLER, fenceUntil: 2_000, terminationUnconfirmed: true };
  const inspect = (kill: ProcessHolderIo["kill"], fields: Record<string, unknown> = {}, now = 3_000) =>
    inspectUpdateMarker(home({ ...marker, ...fields }), { now: () => now, platform: "win32", holder: { platform: "win32", ownScope: WINDOWS_HOST, kill } });
  expect(inspect(fails("ESRCH"), {}, 1_500)).toBe("active");
  expect(inspect(fails("ESRCH"))).toBe("free");
  expect(inspect(fails("EPERM"))).toBe("active");
  expect(inspect(() => true)).toBe("active");
  expect(inspect(fails("ESRCH"), { ownerScope: { host: "x".repeat(32) } })).toBe("unknown");
});

test("the session writes the worker's identity into every marker phase", async () => {
  const root = home();
  const session = createOrchestratedChildSession({ home: root, verifyIdentity: async () => true, holder: io(() => true) });
  expect(session.start()).toEqual({ ok: true });
  const read = () => JSON.parse(readFileSync(join(root, "update-orchestrated.json"), "utf8")) as Record<string, unknown>;
  expect(read()).toMatchObject({ pid: process.pid, phase: "preflight", startTime: start(300), ownerScope: HERE });
  await session.enterMutation();
  expect(read()).toMatchObject({ pid: process.pid, phase: "mutating", startTime: start(300), ownerScope: HERE });
});
