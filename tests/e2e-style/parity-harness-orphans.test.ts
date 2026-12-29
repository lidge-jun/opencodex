import { describe, expect, test } from "bun:test";
import { createIsolatedHomes, removeTemporaryFolder } from "../../native/ocx-e2e/drive/guards";
import { assertCleanTeardown, launchIsolated } from "../../native/ocx-e2e/drive/launch";

/** Runs a shell script under the supervisor, which adopts what the script leaves behind. */
async function supervised(lines: string[]) {
  const homes = createIsolatedHomes("ocx-parity-orphans");
  try {
    const proc = await launchIsolated({ homes, argv: ["sh", "-c", lines.join("\n")], listenPort: null, allowOpenEgress: true });
    const output = new Response(proc.stdout).text();
    const exit = await proc.exited;
    const report = await proc.stop();
    assertCleanTeardown("The script", report, true);
    return { exit, output: (await output).trim() };
  } finally {
    removeTemporaryFolder(homes.root);
  }
}

/** Starts a helper that leads its own group and loses its parent at once. */
const orphan = (seconds: string) => '(setsid sh -c \'echo $$ > "$HOME/orphan"; exec sleep ' + seconds + '\' &)';

describe.skipIf(process.platform !== "linux")("orphans below the harness's supervisor", () => {
  // Until an ended process is collected its group still exists, so an engine that waits for the group waits in vain.
  test("an ended orphan is collected while the main process runs", async () => {
    const { exit, output } = await supervised([
      orphan("0.2"),
      'until [ -s "$HOME/orphan" ]; do sleep 0.01; done',
      'group=$(cat "$HOME/orphan")',
      'kill -s 0 -- "-$group" && echo running',
      "for _ in $(seq 100); do",
      '  kill -s 0 -- "-$group" 2>/dev/null || { echo collected; exit 7; }',
      "  sleep 0.02",
      "done",
      "echo kept",
    ]);
    expect(output).toBe("running\ncollected");
    expect(exit).toEqual({ code: 7, signal: null });
  }, 30_000);

  test("orphans that end together with the main process do not cost it its exit code", async () => {
    const { exit } = await supervised([...Array.from({ length: 8 }, () => orphan("0.3")), "sleep 0.3", "exit 7"]);
    expect(exit).toEqual({ code: 7, signal: null });
  }, 30_000);
});
