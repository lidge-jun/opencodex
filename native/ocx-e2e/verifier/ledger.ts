import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { LedgerInput } from "../compare/judge";
import { findArtifactFiles, loadLedger } from "../compare/load";
import { scenario } from "../sim/cases";
import type { CliArgs } from "./run-m1";

// Advance with the port roadmap. A caller cannot move the phase or the UTC clock backwards.
const currentPhase = "phase-17";

export function readRunLedger(args: CliArgs) {
  if (!args.ledger) return;
  if (args.engineA === args.engineB || args.updateKnownDifferences) throw new Error("--ledger needs a TS/Rust comparison without registry updates");
  const path = resolve(args.ledger);
  const directory = statSync(path).isDirectory();
  const root = directory ? path : dirname(path);
  const files = directory ? findArtifactFiles(".", { root }) : [basename(path)];
  const now = new Date();
  const selected = new Set(args.cases.map(id => scenario(id).value.id));
  const entries = loadLedger(files, { root, now, currentPhase }).map(({ value, file }) => {
    if (basename(file) !== value.id + ".json") throw new Error("Expected ledger file " + value.id + ".json");
    for (const id of value.cases) if (!selected.has(id)) throw new Error("Unused ledger entry " + value.id + " for unselected or unknown case " + id);
    return value;
  });
  const digest = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
  return {
    evidence: { currentPhase, now: now.toISOString(), digest },
    forCase(alias: string): LedgerInput { return { now, currentPhase, entries, caseId: scenario(alias).value.id }; },
  };
}
