import type { StopServiceReason } from "../cli/stop-report";
import { isKnownNpmErrorCode, isKnownPosixSyscall } from "./job-text";
import {
  DASHBOARD_FAILURE_ARG,
  DASHBOARD_STOP_ARG,
  dashboardFailureMessage,
  dashboardStopFailureMessage,
  GUI_UPDATE_FAILURE_NEXT_STEP,
  isDashboardDiagnosticReason,
  readDashboardFailure,
  readDashboardProxyDown,
  readDashboardProxyRestored,
  readDashboardStopReason,
  type DashboardFailure,
} from "./update-failure-guidance.mjs";

// npm 9 and earlier use ERR! for the same structured fields. Free text can contain paths.
const NPM_FIELD_LINE = /^\s*npm\s+(?:error|ERR!)\s+([a-z0-9]+)\s+(.*)$/gim;

const KNOWN_REGISTRY_HOSTS = new Set([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "registry.npmmirror.com",
  "npm.pkg.github.com",
]);

const NPM_FIELD_VALIDATORS: Record<string, (value: string) => string | null> = {
  code: value => (isKnownNpmErrorCode(value) ? value : null),
  syscall: value => (isKnownPosixSyscall(value) ? value : null),
  errno: value => (/^-?\d{1,10}$/.test(value) ? String(Number(value)) : null),
  // Even a valid prerelease name can contain private text.
  notarget: () => "no matching version",
};

function npmHttpStatusValue(field: string, value: string): string | null {
  const url = /\bhttps?:\/\/[^\s]+/.exec(value)?.[0];
  if (!url) return `HTTP ${field}`;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return `HTTP ${field}`; }
  // Print only a known hostname. The registry URL may include user information or a private path.
  return KNOWN_REGISTRY_HOSTS.has(parsed.hostname.toLowerCase()) && !parsed.username && !parsed.password
    ? `HTTP ${field} from ${parsed.hostname.toLowerCase()}`
    : `HTTP ${field}`;
}

function npmDiagnosticFields(text: string): string[] {
  const seen = new Map<string, string>();
  for (const match of text.matchAll(NPM_FIELD_LINE)) {
    const field = match[1]!.toLowerCase();
    const value = match[2]!.trim();
    if (seen.has(field) || !value || value.length > 160) continue;
    const validate = NPM_FIELD_VALIDATORS[field];
    const rendered = validate
      ? validate(value)
      : (/^(?:404|401|403|409|429)$/.test(field) ? npmHttpStatusValue(field, value) : null);
    if (rendered === null) continue;
    seen.set(field, rendered);
  }
  return [...seen].map(([field, value]) => `${field}: ${value}`);
}

export function summarizeCommandOutput(
  stdout: string,
  stderr: string,
  status: number | null,
  signal: NodeJS.Signals | null,
  recognizedReason?: string | null,
): string | null {
  if (!stdout && !stderr && status === 0) return null;

  const parts: string[] = [];
  parts.push(signal ? `terminated by ${signal}` : `exit ${status ?? "null"}`);

  const reason = isDashboardDiagnosticReason(recognizedReason) ? recognizedReason! : null;
  if (reason) parts.push(`reason: ${reason === "home-authority-refused" ? "service-authority-refused" : reason}`);

  const fields = npmDiagnosticFields(`${stderr}\n${stdout}`);
  if (fields.length > 0) parts.push(...fields);

  const bytes = Buffer.byteLength(stdout, "utf8") + Buffer.byteLength(stderr, "utf8");
  if (bytes > 0) {
    parts.push(fields.length > 0
      ? `${bytes} bytes of full output withheld`
      : reason
        ? `${bytes} bytes of output withheld`
        : `${bytes} bytes of output withheld (no recognized diagnostic fields)`);
  }

  return parts.join(" · ");
}

export function prepareDashboardMutationCommand(
  kind: "package" | "service",
  platform: NodeJS.Platform,
  nodeLauncher: boolean,
  args: string[],
): { spawnArgs: string[]; stopToken: string | null; failureToken: string | null } {
  const delegatedLauncher = kind === "package" && nodeLauncher && args.at(-1) === "--update-worker-result";
  if (!delegatedLauncher) return { spawnArgs: args, stopToken: null, failureToken: null };
  const failureToken = crypto.randomUUID().replaceAll("-", "");
  const captureStop = platform === "win32" && !args.includes("--update-package-only");
  const stopToken = captureStop ? crypto.randomUUID().replaceAll("-", "") : null;
  const spawnArgs = stopToken
    ? [...args, DASHBOARD_FAILURE_ARG + failureToken, DASHBOARD_STOP_ARG + stopToken]
    : [...args, DASHBOARD_FAILURE_ARG + failureToken];
  return { spawnArgs, stopToken, failureToken };
}

export function readDashboardMutationOutcome(
  stopToken: string | null,
  failureToken: string | null,
  result: { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; error?: unknown },
): {
  summary: string | null;
  stopReason: StopServiceReason | null;
  proxyDown: "service" | "direct" | null;
  proxyRestored: "service" | null;
  failure: DashboardFailure | null;
} {
  const stopReason = readDashboardStopReason(stopToken, result);
  const proxyDown = readDashboardProxyDown(stopToken, result);
  const proxyRestored = readDashboardProxyRestored(stopToken, result);
  const failure = result.signal || result.error ? null : readDashboardFailure(result.stdout, result.status, failureToken);
  const summary = summarizeCommandOutput(
    result.stdout.trim(),
    result.stderr.trim(),
    result.status,
    result.signal,
    stopReason ?? failure?.reason ?? null,
  );
  return { summary, stopReason, proxyDown, proxyRestored, failure };
}

export function resolveDashboardCommandFailureMessage(
  result: {
    status: number | null;
    stopReason?: StopServiceReason | null;
    proxyDown?: "service" | "direct" | null;
    proxyRestored?: "service" | null;
    failure?: DashboardFailure | null;
  },
): string {
  return dashboardStopFailureMessage(result.stopReason, result.proxyDown, result.proxyRestored)
    || dashboardFailureMessage(result.failure)
    || `update command failed (${result.status ?? "?"}). ${GUI_UPDATE_FAILURE_NEXT_STEP}`;
}
