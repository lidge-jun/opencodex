/**
 * Linux only. A helper can start a new session and escape agy's process group.
 * Observe while the leader is still ours. Once bound, a pidfd survives reparenting.
 * This cannot discover an orphan that already left the tree before observation.
 */
import { readFileSync, readdirSync } from "node:fs";
import type { ParentPidfd, openVerifiedPidfd } from "../../service/health-sentinel-linux";
import { AgyAcpTreeCleanupError } from "./process";

interface Entry { pid: number; parent: number; group: number; start: string }
interface Inspector {
  entry(pid: number): Entry | undefined;
  children(pid: number): number[];
  bind: typeof openVerifiedPidfd;
}

function proc<T>(read: () => T): T | undefined {
  try { return read(); } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

function entry(pid: number): Entry | undefined {
  const line = proc(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!line) return;
  const fields = line.slice(line.lastIndexOf(")") + 1).trim().split(/\s+/);
  if (!fields[19]) throw new AgyAcpTreeCleanupError();
  if (["Z", "X"].includes(fields[0]!) && Number(fields[17]) <= 1) return;
  return { pid, parent: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
}

function children(pid: number): number[] {
  const tasks = "/proc/" + pid + "/task/";
  return (proc(() => readdirSync(tasks)) ?? []).flatMap(tid => {
    const list = proc(() => readFileSync(tasks + tid + "/children", "utf8"));
    return list?.trim() ? list.trim().split(/\s+/).map(Number) : [];
  });
}

export async function linuxDescendantObserver() {
  const { openVerifiedPidfd } = await import("../../service/health-sentinel-linux");
  return (pid: number) => descendantReaper(pid, { entry, children, bind: openVerifiedPidfd });
}

/** Wrap the normal group reap, including its TERM grace, without changing any other adapter's reaper. */
export function descendantReaper(pid: number, inspect: Inspector) {
  let root: Entry | undefined;
  let unavailable = false;
  try { root = inspect.entry(pid); } catch { unavailable = true; }
  const belongs = (node: Entry) => {
    const now = inspect.entry(node.pid);
    return now?.start === node.start && now.parent === node.parent;
  };

  return async (reapGroup: () => Promise<void>) => {
    const detached = new Map<string, { node: Entry; handle: ParentPidfd }>();
    const refused = new Map<string, Entry>();
    let uncertain = unavailable;
    const scan = () => {
      try {
        if (!root || root.parent !== process.pid || !belongs(root)) return;
        const queue = [[root]];
        const seen = new Set([pid]);
        for (let chain = queue.pop(); chain; chain = queue.pop()) {
          const parent = chain.at(-1)!;
          for (const id of inspect.children(parent.pid)) {
            if (seen.has(id)) continue;
            seen.add(id);
            // Limit synchronous teardown work even for a CLI with a very large tree.
            if (seen.size > 1024 || chain.length > 64) { uncertain = true; return; }
            const node = inspect.entry(id);
            if (!node || node.parent !== parent.pid) continue;
            const path = [...chain, node];
            queue.push(path);
            const key = id + "@" + node.start;
            if (node.group === pid || detached.has(key)) continue;
            const bound = inspect.bind(id, () => path.every(belongs));
            if (bound.kind === "bound") {
              detached.set(key, { node, handle: bound.handle });
              refused.delete(key);
            } else refused.set(key, node);
          }
        }
      } catch { uncertain = true; }
    };
    scan();
    const timer = setInterval(scan, 50);
    try {
      try { await reapGroup(); }
      finally {
        clearInterval(timer);
        for (const { handle } of detached.values()) {
          try { if (handle.terminate(9) === "failed") uncertain = true; } catch { uncertain = true; }
        }
      }
      const deadline = performance.now() + 500;
      for (const { node } of detached.values()) {
        while (inspect.entry(node.pid)?.start === node.start) {
          if (performance.now() >= deadline) throw new AgyAcpTreeCleanupError();
          await Bun.sleep(10);
        }
      }
      // A helper can lose its parent during binding and then exit with the group.
      // Never signal an unbound PID. Only absence or a different start time clears it.
      for (const node of refused.values()) {
        if (inspect.entry(node.pid)?.start === node.start) throw new AgyAcpTreeCleanupError();
      }
      if (uncertain) throw new AgyAcpTreeCleanupError();
    } catch (error) {
      if (error instanceof AgyAcpTreeCleanupError) throw error;
      throw new AgyAcpTreeCleanupError();
    } finally {
      for (const { handle } of detached.values()) handle.close();
    }
  };
}
