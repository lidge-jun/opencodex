import { dlopen, ptr } from "bun:ffi";
import { hasEnded, readProcessTable } from "./process-table";

const PR_SET_CHILD_SUBREAPER = 36;
const WNOHANG = 1;
const P_ALL = 0;
const WEXITED = 4;
const WNOWAIT = 0x01000000;

function openLibc() {
  const symbols = {
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    waitpid: { args: ["i32", "ptr", "i32"], returns: "i32" },
    waitid: { args: ["i32", "u32", "ptr", "i32"], returns: "i32" },
  } as const;
  try {
    return dlopen("libc.so.6", symbols).symbols;
  } catch {
    return dlopen("libc.so", symbols).symbols;
  }
}

let libc: ReturnType<typeof openLibc> | null = null;

/** From now on the kernel makes this process the parent of every descendant whose own parent ends. */
export function adoptOrphans(): void {
  libc ??= openLibc();
  if (libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0) throw new Error("prctl(PR_SET_CHILD_SUBREAPER) failed");
}

/** Collects every ended child and tells whether any child is left. It also takes exit statuses that Bun still waits for. */
export function collectEndedChildren(): boolean {
  libc ??= openLibc();
  const status = new Int32Array(1);
  let result = libc.waitpid(-1, ptr(status), WNOHANG);
  while (result > 0) result = libc.waitpid(-1, ptr(status), WNOHANG);
  return result === 0;
}

/**
 * Collects ended orphans, as the init process does outside of the harness. Until then an orphan still counts as a
 * member of its process group, so an engine that waits for a group to disappear would wait in vain. The child with
 * the PID `except` is left to Bun, which needs its exit status.
 */
export function collectEndedOrphans(except: number): void {
  libc ??= openLibc();
  const info = new Int32Array(32);
  // Asks without collecting anything. The first field, si_signo, stays 0 while no child has ended.
  if (libc.waitid(P_ALL, 0, ptr(info), WEXITED | WNOHANG | WNOWAIT) !== 0 || info[0] === 0) return;
  for (const entry of readProcessTable().values()) {
    if (entry.parentPid === process.pid && entry.pid !== except && hasEnded(entry)) libc.waitpid(entry.pid, ptr(info), WNOHANG);
  }
}
