import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { namespaceUnavailableReason } from "../../native/ocx-e2e/drive/network";
import { PULL_REQUEST_FAULTS, type LiveResult } from "../../native/ocx-e2e/mutate/live";
import { repoPath, repoRoot } from "../helpers/repo-root";

/** The engine must not reach the public network, so this needs a network namespace. A CI job that promises one sets the variable. */
const NAMESPACE = namespaceUnavailableReason();
const IS_REQUIRED = process.env.OCX_REQUIRE_NETNS === "1";
if (NAMESPACE !== null && !IS_REQUIRED) console.warn("The live faults are skipped: " + NAMESPACE);

/**
 * Starts the TypeScript engine for every fault, so this file takes about 40 seconds. All of it is one run of the
 * command line that the self-check uses too, and each test reads its part of the result.
 */
describe.skipIf(NAMESPACE !== null && !IS_REQUIRED)("live faults around the real engine", () => {
  let scratch: string | undefined;
  let results: LiveResult[] = [];
  let output = "";

  beforeAll(async () => {
    if (NAMESPACE !== null) throw new Error("OCX_REQUIRE_NETNS is set, but there is no network namespace: " + NAMESPACE);
    scratch = mkdtempSync(join(tmpdir(), "ocx-live-faults-"));
    const file = join(scratch, "results.json");
    const child = Bun.spawn([process.execPath, repoPath("native/ocx-e2e/mutate/run-live.ts"), "--faults", "pull-request", "--out-json", file], {
      cwd: repoRoot(), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    output = stdout + stderr;
    if (!existsSync(file)) throw new Error("The run broke off:\n" + output);
    results = JSON.parse(readFileSync(file, "utf8")) as LiveResult[];
  }, 240_000);
  afterAll(() => { if (scratch) rmSync(scratch, { recursive: true, force: true }); });

  const resultOf = (id: string) => {
    const found = results.filter((result) => result.id === id);
    expect(found, output).toHaveLength(1);
    return found[0]!;
  };

  test("the run has exactly the expected steps", () => {
    expect(results.map(({ id }) => id), output).toEqual(["control R01", "mutations R01", "control R04", ...PULL_REQUEST_FAULTS]);
  });

  test.each(["R01", "R04"])("the comparator sees no difference in %s when the relays only pass bytes on", (scenario) => {
    expect(resultOf("control " + scenario)).toMatchObject({ problems: [], mismatchCount: 0, evidence: { applied: 0 } });
  });

  test("the recorded mutations of the engine's own trace are all noticed", () => {
    expect(resultOf("mutations R01").problems).toEqual([]);
  });

  test.each(PULL_REQUEST_FAULTS)("the comparator rejects %s for the expected reason only", (fault) => {
    const { problems, mismatchCount, evidence } = resultOf(fault);
    expect(problems).toEqual([]);
    expect(mismatchCount).toBeGreaterThan(0);
    expect(evidence!.applied).toBeGreaterThan(0);
  });

  test("a cancellation reaches the upstream, stays there under the fault, and nothing outlives the run", () => {
    const pathOf = (id: string) => {
      const { beforeStop, afterClose } = resultOf(id).evidence!;
      expect(afterClose).toEqual({ openConnections: 0, upstreamSockets: 0, activeResponses: 0, unfinishedDispatches: 0 });
      return { ...beforeStop, upstreamConnections: beforeStop.upstreamConnections.filter(({ carriedPost }) => carriedPost) };
    };
    const ended = { upstreamConnections: [{ carriedPost: true, isNearOpen: false, isFarOpen: false }], upstreamAborted: [true], activeResponses: 0 };
    expect(pathOf("control R04")).toEqual(ended);
    expect(pathOf("delay-cancellation")).toEqual(ended);
    expect(pathOf("ignore-cancellation")).toEqual({
      upstreamConnections: [{ carriedPost: true, isNearOpen: false, isFarOpen: true }], upstreamAborted: [false], activeResponses: 1,
    });
  });
});
