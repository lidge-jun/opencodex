import { expect, test } from "bun:test";
import { ownerState, ownEvidence, type OwnerDeps } from "../../src/codex/prompt-lock-owner";
import { INIT_PID_NAMESPACE_SCOPE, UNPROVABLE_OWNER_SCOPE } from "../../src/lib/process-holder.mjs";

// A Codex prompt/config lock owner that records its creation identity and PID space.
const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const HOST = { hostname: "box", machine: "m".repeat(32) };
const OWNER = 4242;
const stat = (pid: number, start: number) => `${pid} (p) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0\n`;
const files: Record<string, string> = {
  "/proc/sys/kernel/random/boot_id": `${BOOT}\n`,
  [`/proc/${process.pid}/stat`]: stat(process.pid, 300),
  [`/proc/${OWNER}/stat`]: stat(OWNER, 900),
};
function deps(alive: boolean | undefined): OwnerDeps {
  return {
    isProcessAlive: () => alive, hostIdentity: () => HOST, processStart: () => undefined,
    lstat: () => { throw new Error("unused"); }, uid: () => 501, platform: "linux",
    holder: { platform: "linux", ownScope: HERE, readProcFile: path => files[path] },
  };
}
const record = (fields: Record<string, unknown>) => ({ pid: OWNER, host: HOST, ...fields });

test("an owner stamps its creation identity and PID space beside the older fields", () => {
  expect(ownEvidence(deps(true))).toMatchObject({ pid: process.pid, host: HOST, startTime: `linux:${BOOT}:300`, ownerScope: HERE });
});

test("a live PID that now names another process no longer holds the lock; the recorded process still does", () => {
  expect(ownerState(record({ startTime: `linux:${BOOT}:500`, ownerScope: HERE }), deps(true))).toBe("dead");
  expect(ownerState(record({ startTime: `linux:${BOOT}:900`, ownerScope: HERE }), deps(true))).toBe("live");
  expect(ownerState(record({ ownerScope: HERE }), deps(true))).toBe("live");
  expect(ownerState(record({ startTime: `linux:${BOOT}:500`, ownerScope: HERE }), deps(undefined))).toBe("live");
});

test("an unused PID releases only an owner of this PID space", () => {
  expect(ownerState(record({ startTime: `linux:${BOOT}:900`, ownerScope: HERE }), deps(false))).toBe("dead");
  expect(ownerState(record({ startTime: `linux:${BOOT}:900`, ownerScope: { ...HERE, pidNamespace: "p".repeat(32) } }), deps(false))).toBe("live");
  expect(ownerState(record({ ownerScope: { ...UNPROVABLE_OWNER_SCOPE } }), deps(false))).toBe("live");
});

test("malformed identity fields are unsafe, and an older record keeps its rule", () => {
  expect(ownerState(record({ startTime: 5, ownerScope: HERE }), deps(false))).toBe("unsafe");
  expect(ownerState(record({ ownerScope: [] }), deps(false))).toBe("unsafe");
  expect(ownerState(record({}), deps(false))).toBe("dead");
  expect(ownerState(record({}), deps(true))).toBe("live");
});
