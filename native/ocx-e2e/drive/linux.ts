import { dlopen, ptr } from "bun:ffi";

const PR_SET_CHILD_SUBREAPER = 36;
const WNOHANG = 1;

function openLibc() {
  const symbols = {
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    waitpid: { args: ["i32", "ptr", "i32"], returns: "i32" },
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
