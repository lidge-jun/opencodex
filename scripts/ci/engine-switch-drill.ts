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
  type SwitchDrillResult,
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

export function evaluateSwitchDrillFailures(drill: SwitchDrillResult): string[] {
  const failures: string[] = [];
  if (!drill.configPreserved) failures.push("config.json was not preserved across engine transitions");
  if (!drill.adminTokenPreserved) failures.push("admin-api-token was not preserved across engine transitions");
  if (drill.staleLockFilesAfterStops.length > 0) {
    failures.push(`stale lock files: ${drill.staleLockFilesAfterStops.join(", ")}`);
  }
  if (drill.tsEpochReturn <= drill.tsEpochInitial) {
    failures.push("TS writerEpoch did not monotonically increase");
  }
  for (const probe of drill.unportedProbes) {
    if (
      probe.status !== 501
      || probe.code !== "engine_route_unported"
      || probe.type !== "not_implemented"
      || probe.retryAfter !== null
    ) {
      failures.push(`unported probe failed for ${probe.method} ${probe.path}: ${JSON.stringify(probe)}`);
    }
  }
  if (drill.unknownProbeStatus !== 404 || drill.unknownProbeCode !== "not_found") {
    failures.push(`unknown route probe failed: status=${drill.unknownProbeStatus} code=${drill.unknownProbeCode}`);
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
