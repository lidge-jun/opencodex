#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { requireNamespace } from "../drive/network";
import { REPO_ROOT } from "../verifier/engine-runner";
import { runSoakNegativeControls } from "./controls";
import { formatSoakJson, formatSoakMarkdown } from "./report";
import { getGitHeadSha, runDualEngineSoak } from "./runner";
import { DEFAULT_SOAK_THRESHOLDS, SOAK_WORKLOAD_PRESETS, type SoakProfileName, type SoakReport, type SoakRunMode } from "./types";

export interface SoakCliArgs {
  mode: SoakRunMode;
  profile: SoakProfileName;
  rustBin?: string;
  outJson?: string;
  outMd?: string;
  allowOpenEgress: boolean;
}

export function parseSoakArgs(argv: readonly string[]): SoakCliArgs {
  let mode: SoakRunMode = "ts-vs-ts";
  let profile: SoakProfileName = "smoke";
  let rustBin: string | undefined;
  let outJson: string | undefined;
  let outMd: string | undefined;
  let allowOpenEgress = false;

  const nextValue = (idx: number, flag: string): string => {
    const value = argv[idx + 1];
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    return value;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--mode") {
      const value = nextValue(i++, arg);
      if (value !== "ts-vs-ts" && value !== "ts-vs-rust" && value !== "controls") {
        throw new Error(`Invalid --mode: ${value}`);
      }
      mode = value;
    } else if (arg === "--profile") {
      const value = nextValue(i++, arg);
      if (value !== "smoke" && value !== "standard" && value !== "soak") {
        throw new Error(`Invalid --profile: ${value}`);
      }
      profile = value;
    } else if (arg === "--rust-bin") {
      rustBin = nextValue(i++, arg);
    } else if (arg === "--out-json") {
      outJson = nextValue(i++, arg);
    } else if (arg === "--out-md") {
      outMd = nextValue(i++, arg);
    } else if (arg === "--allow-open-egress") {
      allowOpenEgress = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun native/ocx-e2e/soak/run.ts [--mode ts-vs-ts|ts-vs-rust|controls] [--profile smoke|standard|soak] [--rust-bin <path>] [--out-json <path>] [--out-md <path>] [--allow-open-egress]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { mode, profile, rustBin, outJson, outMd, allowOpenEgress };
}

function writeOut(outPath: string, content: string): void {
  const abs = resolve(REPO_ROOT, outPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

export async function runSoakCli(args: SoakCliArgs): Promise<{ exitCode: number; report: SoakReport }> {
  let exitCode: number;
  let report: SoakReport;

  if (args.mode === "controls") {
    const result = await runSoakNegativeControls(args.allowOpenEgress);
    exitCode = result.passed ? 0 : 1;
    report = {
      schemaVersion: 1,
      mode: "controls",
      verdict: result.passed ? "PASS" : "FAIL",
      platform: `${process.platform}/${process.arch}`,
      commitSha: getGitHeadSha(),
      timestamp: new Date().toISOString(),
      workload: SOAK_WORKLOAD_PRESETS[args.profile],
      thresholds: DEFAULT_SOAK_THRESHOLDS[args.profile],
      engineA: null,
      engineB: null,
      comparison: null,
      failures: [],
      controls: result.controls,
    };
  } else {
    const outcome = await runDualEngineSoak({
      mode: args.mode,
      profile: args.profile,
      rustBin: args.rustBin,
      allowOpenEgress: args.allowOpenEgress,
    });
    exitCode = outcome.exitCode;
    report = outcome.report;
  }

  const md = formatSoakMarkdown(report);
  console.log(md);
  if (args.outJson) writeOut(args.outJson, formatSoakJson(report));
  if (args.outMd) writeOut(args.outMd, md);
  return { exitCode, report };
}

if (import.meta.main) {
  try {
    const cliArgs = parseSoakArgs(process.argv.slice(2));
    if (!cliArgs.allowOpenEgress) {
      await requireNamespace(import.meta.path, process.argv.slice(2));
    }
    const { exitCode } = await runSoakCli(cliArgs);
    process.exit(exitCode);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
}
