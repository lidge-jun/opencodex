import {
  MAX_AGY_VERSION_OUTPUT_LENGTH,
  readAgyExecutable,
} from "../adapters/agy-acp/binary";
import { agyAcpProbeEnv } from "../adapters/agy-acp/env";
import {
  AgyAcpCleanupError,
  AgyAcpTreeCleanupError,
  agySpawnCreatedNoProcess,
  type AgyAcpChild,
  type TurnWorkspace,
} from "../adapters/agy-acp/process";
import type { ChildLifecycle } from "./child-lifecycle";

const VERSION_TIMEOUT_MS = 10_000;

export async function runDelegationVersionProbe(
  binary: string,
  { makeTempWorkspace, spawnChild, reapChild, platform }: ChildLifecycle,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const executable = readAgyExecutable(binary);
  if (!executable) return undefined;
  let tempWorkspace: TurnWorkspace | undefined;
  let child: AgyAcpChild | undefined;
  let spawnFailed = false;
  let closed = false;
  let version: string | undefined;
  try {
    tempWorkspace = await makeTempWorkspace();
    if (signal?.aborted || readAgyExecutable(binary)?.identity !== executable.identity) {
      throw new Error("Version probe cancelled before spawn");
    }
    const probe = spawnChild(executable.path, ["--version"], {
      cwd: tempWorkspace.dir,
      env: agyAcpProbeEnv(tempWorkspace),
    });
    child = probe;
    let out: string | undefined = "";
    const exitCode = await new Promise<number | null | undefined>(resolve => {
      const finish = (code?: number | null): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(code);
      };
      const onAbort = (): void => finish();
      const timer = setTimeout(onAbort, VERSION_TIMEOUT_MS);
      probe.on("error", (error: NodeJS.ErrnoException) => {
        spawnFailed = agySpawnCreatedNoProcess(probe, error);
        finish();
      });
      probe.once("close", (code: number | null) => {
        closed = true;
        finish(code);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) return onAbort();
      const { stdin, stdout, stderr } = probe;
      if (!stdin || !stdout || !stderr) {
        out = undefined;
        return;
      }
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        if (out !== undefined) {
          out = out.length + chunk.length <= MAX_AGY_VERSION_OUTPUT_LENGTH ? out + chunk : undefined;
        }
      });
      stderr.on("data", () => { /* discard raw stderr */ });
      stdin.on("error", () => { /* ignore pipe error */ });
      stdin.end();
    });
    if (exitCode === 0 && !signal?.aborted) version = out;
  } catch {
    /* probe failed */
  } finally {
    if (tempWorkspace) {
      let retainWorkspace = false;
      if (child && !spawnFailed && !(closed && platform === "win32")) {
        try {
          await reapChild(child, true);
        } catch (error) {
          if (error instanceof AgyAcpCleanupError) {
            retainWorkspace = true;
            if (!(error instanceof AgyAcpTreeCleanupError) || error.platform !== "win32") {
              version = undefined;
            }
          }
        }
      }
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      if (!retainWorkspace) {
        await tempWorkspace.remove().catch(() => { /* best-effort temp cleanup */ });
      }
    }
  }
  return signal?.aborted ? undefined : version;
}
