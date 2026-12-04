import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { journalProcessOwner, journalProcessOwnerMayBeLive } from "../../src/codex/journal";
import { INIT_PID_NAMESPACE_SCOPE, type ProcessHolderIo } from "../../src/lib/process-holder.mjs";
import { repoPath } from "../helpers/repo-root";

const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const fails = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const files: Record<string, string> = {
  "/proc/sys/kernel/random/boot_id": `${BOOT}\n`,
  "/proc/4242/stat": "4242 (other) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 900 0 0\n",
};
const io = (kill: ProcessHolderIo["kill"]): ProcessHolderIo => ({ platform: "linux", ownScope: HERE, kill, readProcFile: path => files[path] });

test("the journal keeps a process owner's identity and drops a malformed one", () => {
  expect(journalProcessOwner({ kind: "process", pid: 4242, startTime: `linux:${BOOT}:900`, ownerScope: HERE }))
    .toEqual({ kind: "process", pid: 4242, startTime: `linux:${BOOT}:900`, ownerScope: HERE });
  expect(journalProcessOwner({ kind: "process", pid: 4242, startTime: 9, ownerScope: [1] })).toEqual({ kind: "process", pid: 4242 });
  expect(journalProcessOwner({ kind: "process", pid: 0 })).toBeNull();
  expect(journalProcessOwner({ kind: "client", apiKeyId: "k" })).toBeNull();
});

test("an older journal owner is gone only by ESRCH; an invalid PID names no owner", () => {
  expect(journalProcessOwnerMayBeLive({ kind: "process", pid: 4242 }, io(fails("ESRCH")))).toBe(false);
  for (const code of ["EPERM", "EIO"]) expect(journalProcessOwnerMayBeLive({ kind: "process", pid: 4242 }, io(fails(code)))).toBe(true);
  expect(journalProcessOwnerMayBeLive({ kind: "process", pid: Number.NaN }, io(() => true))).toBe(false);
});

test("an identified journal owner is gone only by positive evidence in its own PID space", () => {
  const owner = (start: number, ownerScope: object = HERE) => ({ kind: "process" as const, pid: 4242, startTime: `linux:${BOOT}:${start}`, ownerScope });
  expect(journalProcessOwnerMayBeLive(owner(500), io(fails("EPERM")))).toBe(false);
  expect(journalProcessOwnerMayBeLive(owner(900), io(() => true))).toBe(true);
  expect(journalProcessOwnerMayBeLive(owner(500, { ...HERE, pidNamespace: "p".repeat(32) }), io(fails("ESRCH")))).toBe(true);
});

test("journal recovery, adoption and the startup fence use the journal owner's identity", () => {
  const journal = readFileSync(repoPath("src/codex/journal.ts"), "utf8");
  expect(journal).toContain('{ kind: "process", pid: process.pid, ...selfHolderIdentity() }');
  expect(journal).toContain("owner: { kind: \"process\", pid: process.pid, ...selfHolderIdentity() } });");
  expect(journal).toContain("if (journalProcessOwnerMayBeLive(processOwner)) return false;");
  expect(readFileSync(repoPath("src/cli/cross-home-owner.ts"), "utf8")).toContain("journalProcessOwnerMayBeLive(owner)");
});
