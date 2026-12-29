import { createRequire } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRealBunBinary } from "./bun-binary-validator.mjs";
import { scopeTranspilerCacheToRuntime } from "./bun-transpiler-cache-scope.mjs";
import { isStandaloneBinary } from "./standalone";

export { isRealBunBinary };

const require = createRequire(import.meta.url);

const BUN_OVERRIDE_ENV = "OPENCODEX_BUN_PATH";

// Env marker stamped by whichever launcher selected the Bun binary, then read back inside the
// launched process.
export const BUN_RUNTIME_SOURCE_ENV = "OCX_BUN_RUNTIME_SOURCE";

export const BUN_RUNTIME_PATH_ENV = "OCX_BUN_RUNTIME_PATH";

export type BunRuntimeSource = "override" | "bundled" | "process" | "standalone";

/** A checked Desktop executable may be admitted without a package fallback.
 * Carry its exact path across in-process copies; serialized service state cannot supply this key. */
export const machineDesktopRuntimePath = Symbol("machineDesktopRuntimePath");

/** The only provenance values any surface may accept off the wire or out of the env. */
export const BUN_RUNTIME_SOURCES: readonly BunRuntimeSource[] = ["override", "bundled", "process", "standalone"];

export type DurableBunRuntime = {
  path: string;
  source: BunRuntimeSource;
  overrideEnv: typeof BUN_OVERRIDE_ENV;
  /**
   * Set only on a Windows service selection of an OpenCodex Desktop installation's ocx.exe
   * (src/service/desktop-runtime.ts, #8938): the installation it came from and the package runtime
   * frozen beside it, which admission and the service wrapper fall back to.
   */
  desktop?: { dir: string; version: string };
  readonly [machineDesktopRuntimePath]?: string;
  /** `cli` names the package entry when the selecting CLI is not that package (a compiled ocx). */
  fallback?: DurableBunRuntime & { cli?: string };
};

/** The provenance this process was launched with, or `undefined` when nothing trustworthy is recorded. */
export function reportedBunRuntimeSource(
  env: NodeJS.ProcessEnv = process.env,
): BunRuntimeSource | undefined {
  const raw = env[BUN_RUNTIME_SOURCE_ENV]?.trim();
  const source = BUN_RUNTIME_SOURCES.find(candidate => candidate === raw);
  if (!source) return undefined;
  // Source and binary are a PAIR: without a recorded path that names THIS
  // executable, the marker describes some other launch and must not be
  // reported (a bare OCX_BUN_RUNTIME_SOURCE inherited from an unrelated
  // parent would otherwise claim a confident wrong origin).
  const recordedPath = env[BUN_RUNTIME_PATH_ENV]?.trim();
  if (!recordedPath || !samePath(recordedPath, process.execPath)) return undefined;
  return source;
}

/** Env pair a launcher stamps for the binary it just selected. */
export function bunRuntimeProvenanceEnv(runtime: DurableBunRuntime): Record<string, string> {
  return { [BUN_RUNTIME_SOURCE_ENV]: runtime.source, [BUN_RUNTIME_PATH_ENV]: runtime.path };
}

// Child environment for a proxy started with `process.execPath` — the runtime this process is
// already using.
export function withProcessRuntimeProvenance(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return { ...env, ...bunRuntimeProvenanceEnv(currentRuntimeProvenance(env)) };
}

/**
 * Provenance for `process.execPath`: the inherited claim when it was minted for this
 * exact executable, otherwise what this executable actually is.
 */
function currentRuntimeProvenance(env: NodeJS.ProcessEnv): DurableBunRuntime {
  const recorded = recordedCurrentRuntime(env);
  if (recorded) return recorded;
  // No marker that describes this binary: report what is running. One resolution
  // supplies both halves so the pair can never disagree.
  const runtime = unmarkedDurableBunRuntime();
  return samePath(runtime.path, process.execPath)
    ? runtime
    : { path: process.execPath, source: "process", overrideEnv: BUN_OVERRIDE_ENV };
}

function recordedCurrentRuntime(env: NodeJS.ProcessEnv): DurableBunRuntime | null {
  const source = reportedBunRuntimeSource(env);
  const path = env[BUN_RUNTIME_PATH_ENV]?.trim();
  if (!source || !path || !samePath(path, process.execPath)) return null;
  return { path, source, overrideEnv: BUN_OVERRIDE_ENV };
}

/**
 * Same file, allowing for the aliases a path can pick up between launch and relaunch:
 * symlinks/junctions, mapped drives, and Windows case differences. Falls back to a
 * lexical comparison when a path cannot be resolved (it may be gone).
 */
function samePath(left: string, right: string): boolean {
  const canonical = (value: string): string => {
    let resolved = value;
    try { resolved = realpathSync(value); } catch { /* keep the literal path */ }
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return canonical(left) === canonical(right);
}

export function bundledBunPath(): string | null {
  try {
    const bunDir = dirname(require.resolve("bun/package.json"));
    for (const name of ["bun.exe", "bun"]) {
      const p = join(bunDir, "bin", name);
      if (isRealBunBinary(p)) return p;
    }
    return null;
  } catch {
    return null;
  }
}

function unmarkedDurableBunRuntime(): DurableBunRuntime {
  const bundled = bundledBunPath();
  if (bundled) return { path: bundled, source: "bundled", overrideEnv: BUN_OVERRIDE_ENV };
  return { path: process.execPath, source: "process", overrideEnv: BUN_OVERRIDE_ENV };
}

export function durableBunRuntime(): DurableBunRuntime {
  if (isStandaloneBinary()) {
    return { path: process.execPath, source: "standalone", overrideEnv: BUN_OVERRIDE_ENV };
  }
  // A durable artifact must use the runtime selected BEFORE Bun auto-loaded a
  // project dotenv. The Node launcher and owned service/shim launchers stamp the
  // selected source/path pair; it is accepted only when it names this exact
  // running executable. Re-reading OPENCODEX_BUN_PATH here would let a project
  // `.env` persist an arbitrary executable into a shim or service.
  return recordedCurrentRuntime(process.env) ?? unmarkedDurableBunRuntime();
}

/**
 * Bun path to bake into durable artifacts (launchd/systemd/Task Scheduler and
 * the Codex auto-start shim). Prefer the bundled binary — it lives under the
 * manager-owned global package directory and survives across `ocx update` — and fall back to the
 * current runtime, which is Bun when launched normally.
 */
export function durableBunPath(): string {
  return durableBunRuntime().path;
}

export function durableBunChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const runtime = durableBunRuntime();
  if (runtime.source !== "bundled" || samePath(runtime.path, process.execPath)) return env;
  let version: unknown;
  try {
    version = JSON.parse(readFileSync(join(dirname(dirname(runtime.path)), "package.json"), "utf8")).version;
  } catch { return env; }
  if (typeof version !== "string" || version === Bun.version) return env;
  return scopeTranspilerCacheToRuntime(env, version, join);
}
