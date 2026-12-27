import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { createIsolatedHomes } from "./guards";
import { assertCleanTeardown, launchIsolated, stopAfter, within } from "./launch";
import { TIMEOUT_MS, type ProbeTarget } from "./probe";

const HERE = dirname(import.meta.path);

/** One outcome per target: "connected", "timeout" or an error code. Started the same way as an engine. */
export async function runProbe(
  targets: ProbeTarget[],
  env: Record<string, string> = {},
  /** The probe limits each attempt itself. The rest is for its start on a busy computer. */
  limitMs: number = targets.length * TIMEOUT_MS + 10_000,
): Promise<string[]> {
  const homes = createIsolatedHomes("ocx-e2e-probe");
  try {
    const probe = await launchIsolated({
      argv: [process.execPath, join(HERE, "probe.ts"), JSON.stringify(targets)],
      homes,
      env,
      listenPort: null,
      // The caller sends public targets only where there is no route to them.
      allowOpenEgress: true,
      // A probe has nothing to finish.
      graceMs: 2_000,
    });
    const output = Promise.all([new Response(probe.stdout).text(), new Response(probe.stderr).text()]);
    // When the guard is lost, neither of the two promises brings a result.
    output.catch(() => undefined);
    // A guard that is frozen passes nothing on, not even the end of the probe.
    const exit = await within(probe.exited, limitMs, "The connection probe").catch(async (error: unknown) => {
      // The probe may still be running, and it uses the folder that is removed below.
      await stopAfter(probe.stop, error);
      throw error;
    });
    const report = await probe.stop();
    const [stdout, stderr] = await output;
    // A probe ends by itself, so only its remaining processes matter here.
    assertCleanTeardown("The connection probe", report, true);
    if (exit.code !== 0) throw new Error("The connection probe failed: " + stderr.trim());
    return JSON.parse(stdout) as string[];
  } finally {
    rmSync(homes.root, { recursive: true, force: true });
  }
}
