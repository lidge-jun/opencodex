import { writeFileSync } from "node:fs";
import { requireNamespace } from "../drive/network";
import { ALL_LIVE_FAULTS, PULL_REQUEST_FAULTS, runLiveFaults, type LiveFaultId, type LiveResult } from "./live";

const USAGE = "Usage: bun native/ocx-e2e/mutate/run-live.ts [--faults all|pull-request|<fault>,<fault>...] [--out-json <path>] [--allow-open-egress]";

interface Args { faults: readonly LiveFaultId[]; outJson: string | null; allowOpenEgress: boolean }

export function parseLiveArgs(argv: readonly string[]): Args {
  const args: Args = { faults: ALL_LIVE_FAULTS, outJson: null, allowOpenEgress: false };
  const isFault = (name: string): name is LiveFaultId => (ALL_LIVE_FAULTS as string[]).includes(name);
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    if (flag === "--allow-open-egress") {
      args.allowOpenEgress = true;
      continue;
    }
    const value = argv[++index];
    if (!["--faults", "--out-json"].includes(flag) || !value || value.startsWith("--")) throw new Error(USAGE);
    if (flag === "--out-json") args.outJson = value;
    else if (value === "all") args.faults = ALL_LIVE_FAULTS;
    else if (value === "pull-request") args.faults = PULL_REQUEST_FAULTS;
    else {
      const names = value.split(",");
      const unknown = names.filter((name) => !isFault(name));
      if (unknown.length > 0) throw new Error("Unknown fault " + unknown.join(", ") + ". " + USAGE);
      args.faults = [...new Set(names.filter(isFault))];
    }
  }
  return args;
}

export function describeLiveResult({ id, problems, mismatchCount, mismatches, seconds }: LiveResult): string {
  const outcome = problems.length > 0 ? "[FAIL] " : "[PASS] ";
  const found = mismatchCount > 0 ? ": " + mismatchCount + " mismatches, first " + mismatches[0] : "";
  return [outcome + id + " (" + seconds + " s)" + found, ...problems.map((problem) => "  " + problem)].join("\n");
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    const { faults, outJson, allowOpenEgress } = parseLiveArgs(argv);
    if (!allowOpenEgress) await requireNamespace(import.meta.path, argv);
    const results = await runLiveFaults(faults, { allowOpenEgress }, (result) => console.log(describeLiveResult(result)));
    if (outJson !== null) writeFileSync(outJson, JSON.stringify(results, null, 2) + "\n");
    process.exit(results.every(({ problems }) => problems.length === 0) ? 0 : 1);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
