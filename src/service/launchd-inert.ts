/**
 * Positive proof that a registered launchd job has no process and cannot start one by itself, for the
 * newer-CLI update restart only (fleet 2026-12-10: a LaunchAgent registered beside OpenCodex Desktop but
 * not running refused every `ocx restart`). Loaded is not the same as owning the proxy, but launchd may
 * still relaunch a job that is merely "not running": a failure inside its throttle window, `KeepAlive`
 * true, or timed, path, socket or event activation. Each of those keeps the job live here.
 */
import { lstatSync, readFileSync } from "node:fs";

const DEFINITION_MAX_BYTES = 64 * 1024;
/** Keys that let launchd start the job without a load or a failed exit. */
const ACTIVATION_KEYS = ["StartInterval", "StartCalendarInterval", "WatchPaths", "QueueDirectories", "StartOnMount", "Sockets", "MachServices", "LaunchEvents"];

/** A definition whose only relaunch is after an unsuccessful exit (what `ocx service install` writes), or none. */
export function launchdDefinitionInert(xml: string): boolean {
  if (!xml.includes("<plist") || ACTIVATION_KEYS.some(key => xml.includes(`<key>${key}</key>`))) return false;
  const keepAlive = xml.split("<key>KeepAlive</key>");
  if (keepAlive.length === 1) return true;
  if (keepAlive.length !== 2) return false;
  return /^\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\s*\/>\s*<\/dict>/.test(keepAlive[1]!);
}

function readDefinition(path: string): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > DEFINITION_MAX_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch { return null; }
}

/**
 * From `launchctl print`: launchd says "not running" and names no pid, the last exit was clean (or the job
 * never ran), so a failure-only KeepAlive has nothing to retry, and the definition it loaded (`path = …`)
 * is inert. Anything unreadable or different is live.
 */
export function launchdJobInert(output: string, read: (path: string) => string | null = readDefinition): boolean {
  if (!/^\s*state = not running\s*$/m.test(output) || /^\s*pid = /m.test(output)) return false;
  if (!/^\s*last exit code = (?:0|\(never exited\))\s*$/m.test(output)) return false;
  const paths = [...output.matchAll(/^\s*path = (\/\S.*?)\s*$/gm)];
  if (paths.length !== 1) return false;
  const xml = read(paths[0]![1]!);
  return xml !== null && launchdDefinitionInert(xml);
}
