/**
 * `ocx storage ledger`: what compression did to the usage history, the way back, and a plain copy.
 *
 * All three work on the files directly. Status and print also work while the proxy runs. Restore
 * needs the lease the proxy holds, so it refuses while one is running.
 */
import { execFileSync } from "node:child_process";
import { CliUsageError, printData, rejectArgs, takeFlag } from "./runtime-api";
import type { UsageLedgerStatus } from "../usage/ledger-status";
import type { UsageLedgerFieldReport, UsageLedgerFieldStat } from "../usage/ledger-field-report";

const STORAGE_LEDGER_USAGE = `Usage:
  ocx storage ledger [status] [--json]
  ocx storage ledger fields [--json]
  ocx storage ledger print
  ocx storage ledger restore [--yes] [--ignore-running] [--json]

fields reports per-field byte contribution across the request history without emitting field values.
print writes the whole request history to standard output, one JSON row per line.
restore puts it back into one plain usage.jsonl. Stop the proxy first. It also stops if
another OpenCodex command may be writing to the history; --ignore-running continues anyway.
Another program that keeps usage.jsonl open for writing can lose rows. Stop it first.`;

const megabytes = (bytes: number): string => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;

async function readStatus(): Promise<UsageLedgerStatus> {
  const { readUsageLedgerStatus } = await import("../usage/ledger-status");
  return readUsageLedgerStatus();
}

function statusLines(status: UsageLedgerStatus): string[] {
  const saved = status.historyBytes - status.storedBytes;
  return [
    `Compression: ${status.compression ? "on" : "off (turn it on with: ocx config set usageLedgerCompression true)"}`,
    `Request history: ${megabytes(status.historyBytes)}, on disk: ${megabytes(status.storedBytes)}${saved > 0 ? ` (${megabytes(saved)} saved)` : ""}`,
    ...(status.compressedParts > 0 ? [`Compressed parts: ${status.compressedParts}`] : []),
    ...(status.waitingFiles > 0 ? ["An older plain file is kept until its compressed copy has been checked."] : []),
    ...(status.waitingRowBytes > 0 ? [`${status.waitingRowBytes} bytes of ${status.strandedRows ? `rows are not shown: ${status.strandedRows}.` : `late rows are not shown yet. ${FINISH_HINT}`}`] : []),
    ...(status.problem ? [`Not saving more space since ${status.problem.since}: ${status.problem.reason}`, "No rows were lost. OpenCodex tries again after a day or after a restart."] : []),
  ];
}

const PRINT_CHUNK_BYTES = 1024 * 1024;
const LATE_ROW_ATTEMPTS = 30;
const FINISH_HINT = "The proxy adds them on its own when it is idle. Without it, run `ocx storage ledger restore --yes`.";

/**
 * Whole rows only: the blank filler between files is left out, everything else stays byte for byte. It
 * refuses while rows wait in an old file, because a script would take the output for the whole history.
 */
async function print(): Promise<void> {
  const [{ openUsageLedger }, { usageLogPath }, { strandedRows, waitingRowBytes }] = await Promise.all([
    import("../usage/ledger-file"), import("../usage/log"), import("../usage/ledger-compaction"),
  ]);
  const stranded = strandedRows(usageLogPath());
  if (stranded) {
    // With a lost manifest it is a finished restore instead, and opening the ledger explains that.
    openUsageLedger().close();
    throw new Error(`Nothing was printed: ${stranded}`);
  }
  // While the proxy moves such rows this lasts milliseconds.
  for (let attempt = 1, waiting = 0; (waiting = waitingRowBytes(usageLogPath())) > 0; attempt += 1) {
    if (attempt === LATE_ROW_ATTEMPTS) throw new Error(`${waiting} bytes of late rows are not in the history yet, so nothing was printed. ${FINISH_HINT}`);
    await Bun.sleep(100);
  }
  const ledger = openUsageLedger();
  const write = (bytes: Buffer): Promise<void> => new Promise((resolve, reject) => {
    process.stdout.write(bytes, error => error ? reject(error) : resolve());
  });
  try {
    let rest = Buffer.alloc(0);
    for (let position = 0; ;) {
      const chunk = Buffer.allocUnsafe(PRINT_CHUNK_BYTES);
      const count = ledger.read(chunk, 0, chunk.length, position);
      if (count === 0) break;
      position += count;
      const bytes = Buffer.concat([rest, chunk.subarray(0, count)]);
      const kept: Buffer[] = [];
      let from = 0;
      for (let end = bytes.indexOf(0x0a); end >= 0; end = bytes.indexOf(0x0a, from)) {
        // Only a line that starts like the filler has to be looked at as a whole.
        if (end > from && (bytes[from]! > 0x20 || bytes.subarray(from, end).toString("latin1").trim() !== "")) kept.push(bytes.subarray(from, end + 1));
        from = end + 1;
      }
      rest = bytes.subarray(from);
      if (kept.length > 0) await write(Buffer.concat(kept));
    }
    if (rest.length > 0) await write(Buffer.concat([rest, Buffer.from("\n")]));
  } catch (error) {
    // The reader of a pipe closed it, as `head` does.
    if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
  } finally {
    ledger.close();
  }
}

/** One line per process whose command line contains "batch": process id, tab, command line. */
const WINDOWS_BATCH_PROCESSES = [
  "$ErrorActionPreference='Stop'",
  "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match 'batch' }"
    + " | ForEach-Object { [string]$_.ProcessId + [char]9 + ($_.CommandLine -replace '\\s+', ' ') }",
].join("; ");

/** Throws when the processes cannot be listed, which must not look like "none is running". */
async function listProcesses(): Promise<Array<{ pid: number; commandLine: string }>> {
  if (process.platform !== "win32") return (await import("../codex/app-server-processes")).listProcessSnapshots();
  // The shared Windows listing only returns Codex processes, so it never sees `ocx batch`.
  const { resolveTrustedWindowsPowerShellExe } = await import("../lib/windows-elevation");
  const output = execFileSync(resolveTrustedWindowsPowerShellExe(), [
    "-NoProfile", "-NoLogo", "-NonInteractive", "-Command", WINDOWS_BATCH_PROCESSES,
  ], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, windowsHide: true });
  return output.split(/\r?\n/).flatMap(line => {
    const [pid, commandLine] = line.split("\t");
    return pid && commandLine ? [{ pid: Number(pid), commandLine }] : [];
  });
}

/**
 * OpenCodex processes that may write to this history without the lease: a proxy of an older version,
 * which the pid file of this home names, and `ocx batch`, which does not say which home it uses.
 */
async function possibleWriters(): Promise<string[]> {
  const [{ readPidFileValue, isLikelyOcxProcess, isOcxCommandLine }, { isProcessAlive }] = await Promise.all([
    import("../config/process-state"), import("../lib/process-control"),
  ]);
  const found: string[] = [];
  const proxy = readPidFileValue();
  if (proxy !== null && proxy !== process.pid && isProcessAlive(proxy) && isLikelyOcxProcess(proxy)) found.push(`a proxy (process ${proxy})`);
  for (const { pid, commandLine } of await listProcesses()) {
    if (pid === process.pid || pid === proxy) continue;
    if (isOcxCommandLine(commandLine) && /(?:^|[\s"'])batch(?:$|[\s"'])/i.test(commandLine)) found.push(`ocx batch (process ${pid})`);
  }
  return found;
}

async function refuseWhileInUse(): Promise<void> {
  const hint = "If it does not use this history, add --ignore-running. A row it is writing at that moment can then be lost.";
  let writers: string[];
  try {
    writers = await possibleWriters();
  } catch {
    throw new Error(`Could not check whether another OpenCodex process is running. ${hint}`);
  }
  if (writers.length > 0) throw new Error(`Still running: ${writers.join(", ")}. Nothing was changed. Wait for it or stop it. ${hint}`);
}

async function restore(argv: string[]): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  const confirmed = takeFlag(args, "--yes");
  const ignoreRunning = takeFlag(args, "--ignore-running");
  rejectArgs(args, STORAGE_LEDGER_USAGE);
  const [{ usageLogPath }, { restoreUsageLedger }, { readLedgerLayout }, { acquireSpendLedgerOwner, SpendLedgerOwnerError }, { loadConfig }] = await Promise.all([
    import("../usage/log"), import("../usage/ledger-compaction"), import("../usage/ledger-layout"), import("../lib/spend-ledger-owner"), import("../config"),
  ]);
  const ledgerPath = usageLogPath();
  if (!confirmed) {
    const status = await readStatus();
    const lines = readLedgerLayout(ledgerPath, { allowOverflow: true }) === null
      ? ["The request history is already one plain usage.jsonl."]
      : [`This writes ${megabytes(status.historyBytes)} back into one plain usage.jsonl and then removes the parts.`, "Nothing was changed. Stop the proxy with `ocx stop` and run this again with --yes."];
    printData(status, wantsJson, lines);
    return;
  }
  let lease: { release(): void };
  try {
    lease = acquireSpendLedgerOwner();
  } catch (error) {
    if (error instanceof SpendLedgerOwnerError && error.code === "SPEND_LEDGER_OWNER_BUSY") {
      throw new Error("The proxy is running. Stop it with `ocx stop` and run this command again.");
    }
    throw error;
  }
  try {
    if (!ignoreRunning) await refuseWhileInUse();
    const outcome = await restoreUsageLedger({ ledgerPath });
    const lines = outcome.kind === "plain"
      ? ["The request history is already one plain usage.jsonl."]
      : [`Restored ${megabytes(outcome.bytes)} into usage.jsonl.`];
    if (loadConfig().usageLedgerCompression === true) {
      lines.push("Compression is still on and starts again with the proxy. Turn it off with: ocx config set usageLedgerCompression false");
    }
    printData(outcome, wantsJson, lines);
  } finally {
    lease.release();
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(2)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatFieldTable(rows: readonly UsageLedgerFieldStat[]): string[] {
  const width = Math.max(5, ...rows.map(row => row.field.length));
  return [
    `  ${"Field".padEnd(width)}  ${"Bytes".padStart(10)}  ${"Share".padStart(7)}  ${"Lines".padStart(8)}  ${"Avg/line".padStart(10)}`,
    ...rows.map(row =>
      `  ${row.field.padEnd(width)}  ${formatBytes(row.bytes).padStart(10)}  ${`${row.sharePct.toFixed(2)}%`.padStart(7)}  ${String(row.lines).padStart(8)}  ${formatBytes(Math.round(row.avgBytesPerLine)).padStart(10)}`,
    ),
  ];
}

interface IncompleteLedgerHistory {
  waitingRowBytes: number;
  strandedRows?: boolean;
}

function fieldReportLines(report: UsageLedgerFieldReport, incomplete?: IncompleteLedgerHistory): string[] {
  const lines = [
    `Total bytes: ${report.totalBytes} (${formatBytes(report.totalBytes)}), lines: ${report.lines} (parsed: ${report.parsedLines}, blank: ${report.blankLines}, malformed: ${report.malformedLines}, oversized: ${report.oversizedLines})`,
    `Accounting: fields ${report.attributedBytes} B + framing ${report.framingBytes} B + unparsed ${report.unparsedBytes} B = ${report.totalBytes} B`,
  ];
  if (incomplete) {
    const detail = incomplete.strandedRows
      ? "stranded rows from an interrupted restore are not included; run `ocx storage ledger status` for recovery steps."
      : `late rows are not included yet. ${FINISH_HINT}`;
    lines.push(`Warning: ${incomplete.waitingRowBytes} bytes of ${detail}`);
  }
  if (report.fields.length > 0) {
    lines.push("Top-level fields:", ...formatFieldTable(report.fields));
  }
  if (report.nestedFields.length > 0) {
    lines.push("Nested fields (included in parent bytes):", ...formatFieldTable(report.nestedFields.slice(0, 20)));
  }
  return lines;
}

async function fields(argv: string[]): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  rejectArgs(args, STORAGE_LEDGER_USAGE);
  const [{ analyzeUsageLedgerFields }, { usageLogPath }, { strandedRows, waitingRowBytes }] = await Promise.all([
    import("../usage/ledger-field-report"), import("../usage/log"), import("../usage/ledger-compaction"),
  ]);
  const ledgerPath = usageLogPath();
  const report = analyzeUsageLedgerFields({ ledgerPath });
  const waiting = waitingRowBytes(ledgerPath);
  const hasStranded = Boolean(strandedRows(ledgerPath));
  const incomplete: IncompleteLedgerHistory | undefined = waiting > 0 || hasStranded
    ? { waitingRowBytes: waiting, ...(hasStranded ? { strandedRows: true } : {}) }
    : undefined;
  const payload = incomplete ? { ...report, incompleteHistory: incomplete } : report;
  printData(payload, wantsJson, fieldReportLines(report, incomplete));
}

export async function handleStorageLedger(argv: string[]): Promise<void> {
  const named = argv[0] !== undefined && !argv[0].startsWith("-");
  const action = named ? argv[0]! : "status";
  const rest = named ? argv.slice(1) : [...argv];
  if (action === "restore") return restore(rest);
  if (action === "fields") return fields(rest);
  if (action === "print") {
    rejectArgs(rest, STORAGE_LEDGER_USAGE);
    return print();
  }
  if (action !== "status") throw new CliUsageError(`unknown ledger action ${action}`, STORAGE_LEDGER_USAGE);
  const wantsJson = takeFlag(rest, "--json");
  rejectArgs(rest, STORAGE_LEDGER_USAGE);
  const status = await readStatus();
  printData(status, wantsJson, statusLines(status));
}
