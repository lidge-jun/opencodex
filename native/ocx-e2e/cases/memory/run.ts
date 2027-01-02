#!/usr/bin/env bun
import { requireNamespace } from "../../drive/network";
import type { EngineKind } from "../../verifier/types";
import { runImageFloodCase } from "./image-flood";
import { runMalformedFuzzCase } from "./malformed-fuzz";

function parseArgs(argv: readonly string[]): { engine: EngineKind; rustBin?: string; allowOpenEgress: boolean } {
  let engine: EngineKind = "ts";
  let rustBin: string | undefined;
  let allowOpenEgress = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--engine") {
      const value = argv[++i];
      if (value !== "ts" && value !== "rust") throw new Error(`Invalid --engine: ${value}`);
      engine = value;
    } else if (arg === "--rust-bin") {
      rustBin = argv[++i];
      if (!rustBin) throw new Error("--rust-bin requires a path");
    } else if (arg === "--allow-open-egress") {
      allowOpenEgress = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { engine, rustBin, allowOpenEgress };
}

if (import.meta.main) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (!args.allowOpenEgress) await requireNamespace(import.meta.path, process.argv.slice(2));
    const flood = await runImageFloodCase(args);
    const fuzz = await runMalformedFuzzCase(args);
    console.log(JSON.stringify({
      engine: args.engine,
      imageFlood: {
        passed: flood.passed,
        peakRssBytes: flood.metrics.memory.peakRssBytes,
        plateauDriftBytes: flood.metrics.memory.plateauDriftBytes,
        postFloodDeltaBytes: flood.metrics.memory.postFloodDeltaBytes,
        fdDelta: flood.metrics.resources.fdDelta,
        orphanChildCount: flood.metrics.resources.orphanChildCount,
        failures: flood.failures,
      },
      malformedFuzz: {
        passed: fuzz.passed,
        casesRun: fuzz.cases.length,
        crashed: fuzz.crashed,
        pidStable: fuzz.pidStable,
        postFuzzHealthy: fuzz.postFuzzHealthy,
        rssDeltaBytes: fuzz.rssDeltaBytes,
        fdDelta: fuzz.fdDelta,
        orphanChildCount: fuzz.orphanChildCount,
        problems: fuzz.problems,
      },
    }, null, 2));
    process.exit(flood.passed && fuzz.passed ? 0 : 1);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
}
