import { basename } from "node:path";
import {
  inspectUnownedConfigState,
  repairUnownedConfigState,
  type UnownedConfigRepairResult,
} from "../lib/config-ownership";
import { unownedRepairConfirmationText } from "../lib/config-ownership-refusal";
import { CliUsageError } from "./runtime-api";
import { interactiveConfirm } from "./interactive-confirm";
import { agentDrivenMarkers } from "./agent-driven";

const USAGE = `Usage: ocx config repair-unowned [--json]
       ocx config repair-unowned --yes --expect-snapshot <token> [--json]

List the OpenCodex files in an old config home that has no ownership metadata.
Running without --yes shows a preview; an interactive terminal can confirm it
there. For non-interactive use, first run the preview, review the list, then
pass its snapshot token with --yes. Only the listed files are recorded so 'ocx
uninstall' can remove them later. Unknown files, directories, and links are
never claimed and are left in place. Never runs automatically.

Options:
  --yes                 Confirm the reviewed preview.
  --expect-snapshot <t> Require the directory to match this preview token.
  --json                Emit a machine-readable result.
  --help                Show this help.`;

export interface ConfigUnownedRepairDeps {
  configDir: string;
  env?: NodeJS.ProcessEnv;
  isTty?: () => boolean;
  confirm?: (question: string, defaultYes: boolean) => Promise<boolean>;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

function defaults(): Required<Omit<ConfigUnownedRepairDeps, "configDir">> {
  return {
    env: process.env,
    isTty: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: (question, defaultYes) => interactiveConfirm({ question, defaultYes }),
    out: line => console.log(line),
    err: line => console.error(line),
  };
}

function emitJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function showHelp(): void {
  console.log(USAGE);
}

/**
 * `ocx config repair-unowned`: explicit, human-confirmed adoption of a home that
 * OpenCodex 2.100.30 or earlier left unowned by writing its lock first.
 *
 * This never claims an arbitrary directory: it checks a fixed allowlist of
 * OpenCodex paths, lists them, asks the user to confirm, and only then writes
 * ownership metadata. A newer file appearing between the listing and the write
 * refuses the operation. Unknown files and directories are never added to the
 * manifest, because the contents of a directory were not shown to the user.
 *
 * The caller wraps this in `runCliAction`, so failures must throw: a returned
 * non-zero number would be ignored by the outer runner and reported as success.
 */
export async function runConfigUnownedRepair(
  argv: string[],
  deps: ConfigUnownedRepairDeps,
): Promise<void> {
  const d = { ...defaults(), ...deps };
  const args = [...argv];
  let yes = false;
  let json = false;
  let expectedSnapshot: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--yes") yes = true;
    else if (arg === "--json") json = true;
    else if (arg === "--expect-snapshot" || arg.startsWith("--expect-snapshot=")) {
      if (expectedSnapshot !== undefined) throw new CliUsageError("--expect-snapshot may only be specified once", USAGE);
      const value = arg === "--expect-snapshot" ? args[++index] : arg.slice("--expect-snapshot=".length);
      if (!value || value.startsWith("--")) throw new CliUsageError("--expect-snapshot requires the preview token", USAGE);
      expectedSnapshot = value;
    }
    else if (arg === "--help" || arg === "-h") { showHelp(); return; }
    else throw new CliUsageError(`Unknown option: ${arg}`, USAGE);
  }
  if (expectedSnapshot !== undefined && !yes) {
    throw new CliUsageError("--expect-snapshot is only used with --yes; run the preview first", USAGE);
  }
  if (yes && expectedSnapshot === undefined) {
    throw new CliUsageError(
      "repair-unowned --yes needs the snapshot from a reviewed preview: run `ocx config repair-unowned --json` first, then pass --expect-snapshot <token>",
      USAGE,
    );
  }
  const configDir = d.configDir;
  const inspection = inspectUnownedConfigState(configDir);
  if (inspection.status === "already-owned") {
    if (json) emitJson({ status: "already-owned" });
    else d.out("This OpenCodex home already has ownership metadata; nothing to repair.");
    return;
  }
  if (inspection.status === "refused") {
    if (json) emitJson({ status: "refused", reason: inspection.reason, files: [] });
    else d.err(`Cannot repair ${basename(configDir)}: ${inspection.reason}.`);
    throw new Error(inspection.reason);
  }

  const entries = inspection.entries;
  const files = entries.map(entry => entry.name);
  const question = unownedRepairConfirmationText(configDir, files);
  const markers = agentDrivenMarkers(d.env);
  if (markers.length > 0) {
    throw new Error(
      "This directory is missing OpenCodex ownership metadata. Repair it from a terminal yourself: "
      + "run `ocx config repair-unowned`, review the list, then confirm. "
      + "Agents and CI cannot confirm that a directory belongs to OpenCodex.",
    );
  }
  if (yes) {
    // --yes is only valid with the token from a preview the operator reviewed.
  } else if (json || !d.isTty()) {
    if (json) emitJson({ status: "preview", files, ignored: inspection.ignored, snapshot: inspection.snapshot });
    else d.out(`${question}\n\nTo repair non-interactively, run:\n  ocx config repair-unowned --yes --expect-snapshot ${inspection.snapshot}`);
    return;
  } else {
    if (!await d.confirm(question, false)) {
      d.out("Nothing changed.");
      return;
    }
  }

  const result: UnownedConfigRepairResult = repairUnownedConfigState(configDir, {
    expected: { files, snapshot: expectedSnapshot ?? inspection.snapshot },
  });
  if (json) emitJson(result);
  if (result.status === "refused") throw new Error(result.reason);
  if (result.status === "already-owned") {
    if (!json) d.out("This OpenCodex home already has ownership metadata; nothing to repair.");
    return;
  }
  if (!json) {
    const claimed = result.claimed;
    const left = result.left;
    d.out(`Repaired ownership for ${claimed.length} OpenCodex file${claimed.length === 1 ? "" : "s"}.`);
    if (left.length > 0) {
      d.out(`Left ${left.length} other file${left.length === 1 ? "" : "s"} in place; they are not on the OpenCodex list.`);
    }
    d.out("Run `ocx uninstall` when you are ready to remove this OpenCodex home.");
  }
}
