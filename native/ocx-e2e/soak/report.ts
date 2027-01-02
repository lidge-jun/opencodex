import type { EngineSoakMetrics, SoakReport } from "./types";

function fmtMiB(bytes: number | null): string {
  if (bytes === null) return "n/a";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function fmtSignedMiB(bytes: number): string {
  const sign = bytes >= 0 ? "+" : "";
  return `${sign}${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function engineRow(m: EngineSoakMetrics): string {
  const cells = [
    m.label,
    m.engine,
    `${m.succeededRequests}/${m.totalRequests}`,
    `${m.steadyTtft.p50Ms} / ${m.steadyTtft.p95Ms} / ${m.steadyTtft.p99Ms}`,
    `${m.steadyLatency.p50Ms} / ${m.steadyLatency.p95Ms} / ${m.steadyLatency.p99Ms}`,
    `${fmtMiB(m.memory.baselineRssBytes)} -> ${fmtMiB(m.memory.peakRssBytes)} -> ${fmtMiB(m.memory.postFloodRssBytes)}`,
    fmtSignedMiB(m.memory.plateauDriftBytes),
    m.resources.fdDelta === null ? "n/a" : `${m.resources.fdDelta >= 0 ? "+" : ""}${m.resources.fdDelta}`,
    String(m.resources.openUpstreamSockets),
    String(m.resources.orphanChildCount),
  ];
  return `| ${cells.join(" | ")} |`;
}

export function formatSoakJson(report: SoakReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** Renders a Go/No-Go Markdown summary table from a structured soak report. */
export function formatSoakMarkdown(report: SoakReport): string {
  const lines: string[] = [
    `# Dual-Engine Soak Report (${report.mode})`,
    "",
    `- **Verdict**: ${report.verdict}`,
    `- **Profile**: ${report.workload.profile}`,
    `- **Platform**: ${report.platform}`,
    `- **Commit**: ${report.commitSha ?? "unknown"}`,
    `- **Timestamp**: ${report.timestamp}`,
    "",
  ];

  if (report.blockedReason) {
    lines.push(`> BLOCKED: ${report.blockedReason}`, "");
  }

  const engines = [report.engineA, report.engineB].filter((e): e is EngineSoakMetrics => e !== null);
  if (engines.length > 0) {
    lines.push(
      "| Label | Engine | OK/Total | TTFT p50/p95/p99 (ms) | Latency p50/p95/p99 (ms) | RSS Base -> Peak -> Post | Wave2-Wave1 Drift | FD Delta | Open Up Sockets | Orphans |",
      "| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |",
      ...engines.map(engineRow),
      "",
    );
  }

  if (report.comparison) {
    lines.push(
      "## Dual-Engine Comparison",
      "",
      `- **p95 TTFT ratio (B / A)**: ${report.comparison.ttftP95Ratio}x`,
      `- **p99 latency ratio (B / A)**: ${report.comparison.latencyP99Ratio}x`,
      `- **Peak RSS delta (B - A)**: ${fmtSignedMiB(report.comparison.peakRssDeltaBytes)}`,
      `- **Post-flood RSS delta (B - A)**: ${fmtSignedMiB(report.comparison.postFloodRssDeltaBytes)}`,
      `- **Plateau drift delta (B - A)**: ${fmtSignedMiB(report.comparison.plateauDriftDeltaBytes)}`,
      "",
    );
  }

  if (report.controls && report.controls.length > 0) {
    lines.push(
      "## Seeded Negative Controls",
      "",
      "| Control | Expected Code | Detected | Exit Code | Detail |",
      "| --- | --- | --- | ---: | --- |",
      ...report.controls.map(
        (c) => `| ${c.id} | ${c.expectedCode} | ${c.detected ? "YES" : "NO"} | ${c.exitCode} | ${c.detail} |`,
      ),
      "",
    );
  }

  if (report.failures.length > 0) {
    lines.push(
      "## Failures",
      "",
      ...report.failures.map((f) => `- \`${f.code}\` (${f.engine}): ${f.message}`),
      "",
    );
  }

  return lines.join("\n");
}
