/** Spawn the full native-client -> OCX -> socket-fixture path in an isolated process. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnClient, type ClientRunResult } from "./client-export-live-wire";
import { removeTreeWithRetry } from "./remove-tree";
import type { StreamHttpRequest, StreamRequest, StreamScenario, StreamTimelineEvent } from "./committed-stream-upstream";

export interface StreamRunReport {
  scenario: StreamScenario;
  result: ClientRunResult;
  failure?: string;
  markerContent: string;
  markerExecutions: number;
  requests: StreamRequest[];
  httpRequests: StreamHttpRequest[];
  timeline: StreamTimelineEvent[];
  fixtureErrors: string[];
  advertisedTools: unknown[];
  socketsAfterClient: number;
  createsAtCancel?: number;
  createsAfterCancel?: number;
  elapsedMs: number;
}

export async function runInterruptedStreamCase(bin: string, scenario: StreamScenario) {
  const scratch = process.env.OCX_TEST_LIVE_SCRATCH ?? join(tmpdir(), "ocx-live-wire");
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, `stream-${scenario}-`));
  for (const name of ["config", "data", "cache", "tmp", "codex", "ocx", "client"]) mkdirSync(join(home, name));
  let audit: string | undefined;
  if (process.env.OCX_TEST_STREAM_AUDIT) {
    mkdirSync(process.env.OCX_TEST_STREAM_AUDIT, { recursive: true });
    audit = mkdtempSync(join(process.env.OCX_TEST_STREAM_AUDIT, `${scenario}-`));
  }
  const env = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"),
    TMPDIR: join(home, "tmp"), CODEX_HOME: join(home, "codex"), OPENCODEX_HOME: join(home, "ocx"),
    OCX_TEST_STREAM_HOME: home, OCX_TEST_LIVE_SCRATCH: join(home, "client"), OCX_TEST_OPENCODE_BIN: bin,
    NO_COLOR: "1", CI: "1",
  };
  const args = [fileURLToPath(new URL("../fixtures/opencode-interrupted-stream-runner.ts", import.meta.url)), scenario];
  try {
    if (audit) writeFileSync(join(audit, "run-spec.json"), JSON.stringify({ executable: process.execPath, args, cwd: home, env }, null, 2));
    const processResult = await spawnClient(process.execPath, args, env, home, 210_000);
    if (audit) writeFileSync(join(audit, "live.log"), processResult.stdout + processResult.stderr);
    const line = processResult.stdout.split("\n").findLast(value => value.startsWith("OCX_STREAM_RESULT "));
    const report: StreamRunReport | undefined = line ? JSON.parse(line.slice("OCX_STREAM_RESULT ".length)) : undefined;
    if (audit) writeFileSync(join(audit, "result.json"), JSON.stringify({ processResult, report }, null, 2));
    return { processResult, report, audit };
  } finally { removeTreeWithRetry(home); }
}
