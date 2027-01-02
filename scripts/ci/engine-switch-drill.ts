#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  validateRequiredCoverageManifest,
  type ManagementRoutesContractDoc,
} from "../../native/ocx-e2e/cases/switch/coverage-gate";
import {
  loadDrillSpec,
  resolveOcxHostBinary,
  runEngineSwitchDrill,
  SYNTHETIC_INPUT_TOKENS,
  SYNTHETIC_OUTPUT_TOKENS,
  SYNTHETIC_TOTAL_TOKENS,
  type DrillSpec,
  type SwitchDrillResult,
  type UsageSummarySnapshot,
} from "../../native/ocx-e2e/cases/switch/runner";

const REPO_ROOT = resolve(dirname(import.meta.path), "..", "..");

export { loadDrillSpec, resolveOcxHostBinary, runEngineSwitchDrill };

export function verifyRequiredCoverageManifests(): { checked: string[]; errors: string[] } {
  const contract = JSON.parse(
    readFileSync(join(REPO_ROOT, "contracts/management-routes.json"), "utf8"),
  ) as ManagementRoutesContractDoc;
  const manifestRelPaths = [
    "native/ocx-e2e/coverage/required/phase-13.json",
    "native/ocx-e2e/coverage/required/phase-14.json",
  ];
  const errors: string[] = [];
  for (const rel of manifestRelPaths) {
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, rel), "utf8")) as unknown;
    for (const err of validateRequiredCoverageManifest(manifest, contract)) {
      errors.push(`${rel}: ${err}`);
    }
  }
  return { checked: manifestRelPaths, errors };
}

function checkUsageTotals(label: string, summary: UsageSummarySnapshot, minRequests: number, failures: string[]): void {
  if (summary.requests < minRequests) {
    failures.push(`${label}: expected requests >= ${minRequests}, got ${summary.requests}`);
  }
  if (summary.inputTokens !== summary.requests * SYNTHETIC_INPUT_TOKENS) {
    failures.push(`${label}: inputTokens mismatch (${summary.inputTokens})`);
  }
  if (summary.outputTokens !== summary.requests * SYNTHETIC_OUTPUT_TOKENS) {
    failures.push(`${label}: outputTokens mismatch (${summary.outputTokens})`);
  }
  if (summary.totalTokens !== summary.requests * SYNTHETIC_TOTAL_TOKENS) {
    failures.push(`${label}: totalTokens mismatch (${summary.totalTokens})`);
  }
}

export function evaluateSwitchDrillFailures(drill: SwitchDrillResult, spec: DrillSpec = loadDrillSpec()): string[] {
  const failures: string[] = [];
  if (!drill.configPreserved) failures.push("config.json was not preserved across engine transitions");
  if (!drill.adminTokenPreserved) failures.push("admin-api-token was not preserved across engine transitions");
  if (drill.staleLockFilesAfterStops.length > 0) {
    failures.push(`stale lock files: ${drill.staleLockFilesAfterStops.join(", ")}`);
  }
  if (drill.tsEpochInitial < 1) failures.push(`tsEpochInitial must be >= 1, got ${drill.tsEpochInitial}`);
  if (drill.tsEpochReturn <= drill.tsEpochInitial) {
    failures.push("TS writerEpoch did not monotonically increase");
  }
  if (drill.usageLinesAfterTsInitial < 1) failures.push("TS initial run persisted 0 usage.jsonl rows");
  if (drill.usageLinesAfterRust <= drill.usageLinesAfterTsInitial) {
    failures.push("Rust run did not append a usage.jsonl row");
  }
  if (drill.usageLinesAfterTsReturn <= drill.usageLinesAfterRust) {
    failures.push("TS return run did not flush a usage.jsonl row");
  }
  checkUsageTotals("rustObservedUsage", drill.rustObservedUsage, drill.usageLinesAfterTsInitial, failures);
  checkUsageTotals("tsReturnObservedUsage", drill.tsReturnObservedUsage, drill.usageLinesAfterRust, failures);
  checkUsageTotals("rollbackObservedUsage", drill.rollbackObservedUsage, 2, failures);

  if (drill.unportedProbes.length !== spec.unportedRouteProbes.length) {
    failures.push(`unportedProbes count mismatch (${drill.unportedProbes.length} vs ${spec.unportedRouteProbes.length})`);
  }
  for (const probe of drill.unportedProbes) {
    const isJson = probe.contentType?.toLowerCase().includes("application/json") === true;
    const hasMessage = typeof probe.message === "string" && probe.message.trim().length > 0;
    if (
      probe.status !== spec.expectedUnportedStatus
      || probe.code !== spec.expectedUnportedCode
      || probe.type !== spec.expectedUnportedType
      || !isJson
      || !hasMessage
      || probe.retryAfter !== null
    ) {
      failures.push(`unported probe failed for ${probe.method} ${probe.path}: ${JSON.stringify(probe)}`);
    }
  }
  if (
    drill.unknownProbeStatus !== spec.unknownRouteProbe.expectedStatus
    || drill.unknownProbeCode !== spec.unknownRouteProbe.expectedCode
  ) {
    failures.push(`unknown route probe failed: status=${drill.unknownProbeStatus} code=${drill.unknownProbeCode}`);
  }
  if (drill.refusals.length !== 3) {
    failures.push(`expected 3 dual-engine refusal probes, got ${drill.refusals.length}`);
  }
  for (const refusal of drill.refusals) {
    if (
      refusal.exitCode === 0
      || refusal.exitCode === null
      || refusal.homeMutated
      || refusal.survivorCount > 0
      || !refusal.incumbentHealthy
    ) {
      failures.push(`dual-engine refusal failed for ${refusal.direction}: ${JSON.stringify(refusal)}`);
    }
  }
  if (drill.rollbackElapsedMs > spec.rollbackBudgetMs) {
    failures.push(`emergency rollback exceeded budget (${drill.rollbackElapsedMs}ms > ${spec.rollbackBudgetMs}ms)`);
  }
  if (drill.rollbackRustKillSignal !== "SIGKILL") {
    failures.push(`emergency rollback did not verify SIGKILL termination (${String(drill.rollbackRustKillSignal)})`);
  }
  if (drill.rollbackUsageLines < 2) {
    failures.push(`emergency rollback persisted fewer than 2 usage.jsonl rows (${drill.rollbackUsageLines})`);
  }
  return failures;
}

function parseCliArgs(argv: readonly string[]): { rustBin?: string; allowOpenEgress: boolean; coverageOnly: boolean } {
  let rustBin: string | undefined;
  let allowOpenEgress = true;
  let coverageOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--rust-bin" && argv[i + 1]) {
      rustBin = argv[++i];
    } else if (arg === "--strict-egress") {
      allowOpenEgress = false;
    } else if (arg === "--allow-open-egress") {
      allowOpenEgress = true;
    } else if (arg === "--coverage-only") {
      coverageOnly = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { rustBin, allowOpenEgress, coverageOnly };
}

if (import.meta.main) {
  const cli = parseCliArgs(process.argv.slice(2));
  const coverage = verifyRequiredCoverageManifests();
  if (coverage.errors.length > 0) {
    for (const err of coverage.errors) console.error(`coverage error: ${err}`);
    process.exit(1);
  }
  if (cli.coverageOnly) {
    console.log(JSON.stringify({ ok: true, coverage }, null, 2));
    process.exit(0);
  }
  const drill = await runEngineSwitchDrill({ rustBin: cli.rustBin, allowOpenEgress: cli.allowOpenEgress });
  const failures = evaluateSwitchDrillFailures(drill);
  console.log(JSON.stringify({ ok: failures.length === 0, coverage: coverage.checked, drill, failures }, null, 2));
  process.exit(failures.length === 0 ? 0 : 1);
}
