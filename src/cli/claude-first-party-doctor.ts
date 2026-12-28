import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { claudeConfigDir } from "../claude/auth-detect";
import { inspectDesktop3pConfigLibrary, type Desktop3pLibraryInspection } from "../claude/desktop-3p";
import {
  inspectDesktopFirstParty,
  observeClaudeDesktopMode,
  resolveClaudeDesktopMode,
  type ClaudeDesktopMode,
} from "../claude/desktop-first-party";
import { inspectDesktopPickerProfile, type DesktopPickerProfileInspection } from "../claude/desktop-picker-profile";
import { firstPartyDesired } from "../claude/first-party-settings";
import { shouldRouteRemoteDesktopAsCli } from "../claude/intercept/client-class";
import { claudeInterceptCaCertPath } from "../claude/intercept/local-ca";
import { pickerCaCertPath, pickerCaFingerprints, pickerLeafCertPath } from "../claude/intercept/picker-ca";
import { inspectPickerTrust, type PickerTrustState, type SecurityRunner } from "../claude/intercept/picker-trust";
import { claudeInterceptConfigured, claudeInterceptProxyPort, isLinkedChildConfig } from "../claude/intercept/port-policy";
import { readClaudeInterceptProxyToken } from "../claude/intercept/proxy-auth";
import {
  claudeInterceptProxyUrl,
  MAX_STATUS_SETTINGS_BYTES,
  readClaudeSettingsEnv,
  type ClaudeInterceptSettingsState,
} from "../claude/intercept/settings";
import { noProxyCoversLoopback } from "../claude/intercept/settings-no-proxy";
import { inspectRemoteHost, type InspectRemoteHostOptions, type RemoteInspectionResult } from "../claude/remote-provision";
import { observeClaudeRemoteTunnel } from "../claude/remote-tunnel";
import { getConfigDir } from "../config/paths";
import type { OcxConfig } from "../types";

export type DoctorCheckLevel = "ok" | "warn" | "fail" | "info";

export interface InterceptProbeResult {
  connectListening: boolean;
  tlsListenerAlive: boolean | null;
}

export interface ClaudeFirstPartyInterceptCheck {
  eligible: boolean;
  proxyPort: number | null;
  connectListening: boolean;
  tlsListenerAlive: boolean | null;
  routeRemoteDesktopAsCli: boolean;
  linkedChild: boolean;
  level: DoctorCheckLevel;
  detail: string;
  hint?: string;
}

export interface ClaudeFirstPartySettingsCheck {
  kind: ClaudeInterceptSettingsState["kind"];
  tokenMatch: boolean;
  portMatch: boolean;
  noProxyCoversLoopback: boolean;
  level: DoctorCheckLevel;
  detail: string;
  hint?: string;
}

export interface ClaudeDesktopLibraryCheck {
  resolvedMode: ClaudeDesktopMode;
  libraryKind: Desktop3pLibraryInspection["kind"];
  pickerProfileKind: DesktopPickerProfileInspection["kind"];
  pickerTrust: PickerTrustState | "not_configured";
  level: DoctorCheckLevel;
  detail: string;
  hint?: string;
}

export interface ClaudeRemoteHostDoctorCheck {
  host: string;
  remotePort: number;
  enabled: boolean;
  tunnelAlive: boolean;
  tunnelPid: number | null;
  tunnelStatus: "live" | "stopped" | "unverified";
  legacyPidfile: "absent" | "unverified";
  probe: RemoteInspectionResult | null;
  level: DoctorCheckLevel;
  detail: string;
  hint?: string;
}

export interface ClaudeFirstPartyDoctorReport {
  intercept: ClaudeFirstPartyInterceptCheck;
  settings: ClaudeFirstPartySettingsCheck;
  desktop: ClaudeDesktopLibraryCheck;
  remoteHosts: ClaudeRemoteHostDoctorCheck[];
  hints: string[];
}

export interface ClaudeFirstPartyDoctorDeps {
  configDir?: string;
  claudeConfigDir?: string;
  platform?: NodeJS.Platform;
  hostEnv?: Readonly<Record<string, string | undefined>>;
  probeIntercept?: (port: number, configDir: string) => Promise<InterceptProbeResult>;
  inspectRemote?: (options: InspectRemoteHostOptions) => Promise<RemoteInspectionResult>;
  inspectPickerTrustOverride?: () => Promise<PickerTrustState | "not_configured">;
  pickerSecurity?: SecurityRunner;
}

/** A legacy record is diagnostic evidence only. Never probe or signal its numeric PID. */
function readLegacyTunnels(configDir: string): Map<string, number> | null {
  const path = join(configDir, "claude-intercept", "remote-tunnels.json");
  const records = new Map<string, number>();
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size > 2 * 1024 * 1024) return null;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(parsed)) return null;
    for (const item of parsed) {
      if (typeof item?.host !== "string" || !Number.isInteger(item.pid) || item.pid <= 1 || item.pid > 0x7fffffff) return null;
      records.set(item.host, item.pid);
    }
    return records;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? records : null;
  }
}

function unverifiedTunnelHint(host: string, legacy: boolean): string {
  const target = legacy ? "any earlier SSH forward" : "the SSH forward";
  const verify = `Inspect ${target} for ${host}. Stop a tunnel only after confirming its command and ownership. Verify that the process exited and the forward closed. OpenCodex will not signal an unverified tunnel.`;
  if (!legacy) return verify;
  return verify + " Archive claude-intercept/remote-tunnels.json outside the home only after verifying every legacy forward has closed. If unsure, leave it in place.";
}

/**
 * Non-mutating liveness check for the local CONNECT proxy and TLS listener behind it.
 * Connects to loopback, sends an authenticated CONNECT api.anthropic.com:443 when the local
 * proxy token is present, and verifies the TLS handshake against the local intercept CA.
 */
export async function probeLocalClaudeIntercept(
  port: number,
  configDir: string,
  timeoutMs = 800,
): Promise<InterceptProbeResult> {
  const token = readClaudeInterceptProxyToken(configDir);
  let caPem: string | null = null;
  try {
    const caPath = claudeInterceptCaCertPath(configDir);
    if (existsSync(caPath)) caPem = readFileSync(caPath, "utf8");
  } catch {
    caPem = null;
  }

  return new Promise<InterceptProbeResult>(resolve => {
    let settled = false;
    const finish = (result: InterceptProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const socket = createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      try { socket.destroy(); } catch { /* ignore */ }
      finish({ connectListening: false, tlsListenerAlive: false });
    }, timeoutMs);

    socket.once("error", () => {
      try { socket.destroy(); } catch { /* ignore */ }
      finish({ connectListening: false, tlsListenerAlive: false });
    });

    socket.once("connect", () => {
      if (!token) {
        try { socket.destroy(); } catch { /* ignore */ }
        finish({ connectListening: true, tlsListenerAlive: null });
        return;
      }
      const auth = Buffer.from(`opencodex:${token}`).toString("base64");
      socket.write(
        `CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`,
      );
      let head = "";
      const onData = (chunk: Buffer) => {
        head += chunk.toString("latin1");
        const headerEnd = head.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        socket.off("data", onData);
        const statusLine = head.slice(0, head.indexOf("\r\n"));
        if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
          try { socket.destroy(); } catch { /* ignore */ }
          finish({ connectListening: true, tlsListenerAlive: false });
          return;
        }
        const tlsSocket = tlsConnect({
          socket,
          servername: "api.anthropic.com",
          ...(caPem ? { ca: caPem, rejectUnauthorized: true } : { rejectUnauthorized: false }),
        });
        tlsSocket.once("secureConnect", () => {
          try { tlsSocket.destroy(); } catch { /* ignore */ }
          finish({ connectListening: true, tlsListenerAlive: true });
        });
        tlsSocket.once("error", () => {
          try { tlsSocket.destroy(); } catch { /* ignore */ }
          finish({ connectListening: true, tlsListenerAlive: false });
        });
      };
      socket.on("data", onData);
    });
  });
}

async function inspectPickerTrustReadOnly(
  configDir: string,
  platform: NodeJS.Platform,
  security?: SecurityRunner,
): Promise<PickerTrustState | "not_configured"> {
  const caPath = pickerCaCertPath(configDir);
  const leafPath = pickerLeafCertPath(configDir);
  if (!existsSync(caPath) || !existsSync(leafPath)) return "not_configured";
  try {
    const pem = readFileSync(caPath, "utf8");
    const { sha1 } = pickerCaFingerprints(pem);
    return await inspectPickerTrust(leafPath, sha1, security, platform);
  } catch {
    return "unknown";
  }
}

export async function collectClaudeFirstPartyDoctorReport(
  config: OcxConfig,
  deps: ClaudeFirstPartyDoctorDeps = {},
): Promise<ClaudeFirstPartyDoctorReport> {
  const configDir = deps.configDir ?? getConfigDir();
  const claudeDir = deps.claudeConfigDir ?? claudeConfigDir();
  const platform = deps.platform ?? process.platform;
  const hostEnv = deps.hostEnv ?? process.env;

  const configured = claudeInterceptConfigured(config);
  const linkedChild = isLinkedChildConfig(config);
  const proxyPort = claudeInterceptProxyPort(config, config.port ?? 10100);
  const eligible = configured && proxyPort !== null;
  const routeRemoteDesktopAsCli = shouldRouteRemoteDesktopAsCli(config, platform, hostEnv);

  const observed = observeClaudeDesktopMode(config, { opencodexConfigDir: configDir, claudeConfigDir: claudeDir });
  const desired = firstPartyDesired(config, observed);
  const firstPartyWanted = desired.desktop || desired.cli;

  // 1) Intercept CONNECT proxy + TLS listener liveness.
  const probeFn = deps.probeIntercept ?? probeLocalClaudeIntercept;
  const probe = eligible
    ? await probeFn(proxyPort, configDir)
    : { connectListening: false, tlsListenerAlive: false };

  let interceptLevel: DoctorCheckLevel;
  let interceptDetail: string;
  let interceptHint: string | undefined;
  const modeTag = [
    linkedChild ? "linked-child" : null,
    routeRemoteDesktopAsCli ? "headless-remote-desktop=on" : null,
  ].filter(Boolean).join(", ");
  const suffix = modeTag ? ` (${modeTag})` : "";

  if (!configured) {
    interceptLevel = firstPartyWanted ? "warn" : "info";
    interceptDetail = `disabled by config or runtimeRole=${config.runtimeRole ?? "standalone"}`;
    if (firstPartyWanted) {
      interceptHint = "Claude 1P is desired but intercept is disabled; enable claudeCode.intercept.enabled (or use ocx link on remote hosts).";
    }
  } else if (proxyPort === null) {
    interceptLevel = firstPartyWanted ? "warn" : "info";
    interceptDetail = "default CONNECT proxy port is outside the TCP port range (probe skipped)";
    interceptHint = "Set claudeCode.intercept.port to an available TCP port from 1 to 65535 to use Claude 1P.";
  } else if (probe.connectListening && probe.tlsListenerAlive === true) {
    interceptLevel = "ok";
    interceptDetail = `CONNECT proxy on 127.0.0.1:${proxyPort} + TLS listener alive${suffix}`;
  } else if (probe.connectListening && probe.tlsListenerAlive === null) {
    interceptLevel = "ok";
    interceptDetail = `CONNECT proxy on 127.0.0.1:${proxyPort} listening (proxy token not yet minted)${suffix}`;
  } else if (probe.connectListening && probe.tlsListenerAlive === false) {
    interceptLevel = "warn";
    interceptDetail = `CONNECT proxy on 127.0.0.1:${proxyPort} is listening, but TLS listener handshake or token auth failed${suffix}`;
    interceptHint = "Restart OpenCodex (`ocx restart`) so the Claude intercept CONNECT proxy and TLS listener re-sync.";
  } else {
    interceptLevel = firstPartyWanted ? "warn" : "info";
    interceptDetail = `not listening on 127.0.0.1:${proxyPort}${suffix}`;
    if (firstPartyWanted) {
      interceptHint = "Start OpenCodex (`ocx start`) or run `ocx claude intercept start` so first-party Claude traffic can connect.";
    }
  }

  // 2) ~/.claude/settings.json ownership, token match, port match, and NO_PROXY loopback coverage.
  const inspection = inspectDesktopFirstParty(config, {
    opencodexConfigDir: configDir,
    claudeConfigDir: claudeDir,
    settingsReadLimit: MAX_STATUS_SETTINGS_BYTES,
  });
  const envRead = readClaudeSettingsEnv(claudeDir, { maxBytes: MAX_STATUS_SETTINGS_BYTES });
  const env = envRead.kind === "env" ? envRead.env : {};
  const token = proxyPort === null ? null : readClaudeInterceptProxyToken(configDir);
  const expectedProxyUrl = token && proxyPort !== null ? claudeInterceptProxyUrl(proxyPort, token) : null;
  const currentProxy = typeof env.HTTPS_PROXY === "string" ? env.HTTPS_PROXY.trim() : null;
  let portMatch = false;
  if (currentProxy) {
    try { portMatch = Number(new URL(currentProxy).port || 80) === proxyPort; } catch { portMatch = false; }
  }
  const tokenMatch = expectedProxyUrl !== null && currentProxy === expectedProxyUrl;
  const noProxyOk = noProxyCoversLoopback(env.NO_PROXY);

  let settingsLevel: DoctorCheckLevel;
  let settingsDetail: string;
  let settingsHint: string | undefined;

  switch (inspection.settings.kind) {
    case "applied":
      settingsLevel = "ok";
      settingsDetail = "owned by opencodex (token match, port match, NO_PROXY covers loopback)";
      break;
    case "stale": {
      const reasons: string[] = [];
      if (proxyPort === null) reasons.push("no usable intercept port");
      else {
        if (!tokenMatch) reasons.push("token mismatch");
        if (!portMatch) reasons.push("port mismatch");
      }
      if (!noProxyOk) reasons.push("NO_PROXY missing loopback");
      settingsLevel = "warn";
      settingsDetail = `owned by opencodex but stale (${reasons.join(", ") || "drift detected"})`;
      if (proxyPort !== null) settingsHint = "Refresh ~/.claude/settings.json with `ocx ensure` or `ocx claude config set --first-party on`.";
      break;
    }
    case "foreign":
      settingsLevel = "warn";
      settingsDetail = "foreign HTTPS_PROXY / NODE_EXTRA_CA_CERTS present (preserved untouched)";
      if (firstPartyWanted) {
        settingsHint = "Remove the foreign HTTPS_PROXY / NODE_EXTRA_CA_CERTS from ~/.claude/settings.json if you want OpenCodex 1P intercept to manage it.";
      }
      break;
    case "unreadable":
      settingsLevel = "fail";
      settingsDetail = `unreadable or invalid JSON at ${inspection.settings.path}`;
      settingsHint = `Fix invalid JSON in ${inspection.settings.path} before running Claude 1P apply.`;
      break;
    case "absent":
      settingsLevel = firstPartyWanted ? "warn" : "info";
      settingsDetail = firstPartyWanted ? "no intercept env written (1P is desired)" : "absent (1P not active)";
      if (firstPartyWanted && proxyPort !== null) {
        settingsHint = desired.desktop
          ? "Apply Claude Desktop first-party settings with `ocx claude desktop apply --first-party`."
          : "Apply Claude CLI first-party settings with `ocx claude config set --first-party on`.";
      }
      break;
  }

  // 3) Desktop configLibrary/_meta.json & picker CA trust status.
  const resolvedMode = resolveClaudeDesktopMode(config, observed);
  let libraryKind: Desktop3pLibraryInspection["kind"] = "not_installed";
  try {
    libraryKind = inspectDesktop3pConfigLibrary({
      appliedFingerprint: config.claudeCode?.desktopProfile?.appliedFingerprint ?? null,
    }).kind;
  } catch {
    libraryKind = "broken";
  }
  let pickerProfileKind: DesktopPickerProfileInspection["kind"] = "absent";
  try {
    pickerProfileKind = inspectDesktopPickerProfile({ configDir, platform }).kind;
  } catch {
    pickerProfileKind = "unsafe";
  }
  const pickerTrust = deps.inspectPickerTrustOverride
    ? await deps.inspectPickerTrustOverride()
    : await inspectPickerTrustReadOnly(configDir, platform, deps.pickerSecurity);

  let desktopLevel: DoctorCheckLevel = "ok";
  let desktopDetail = `mode=${resolvedMode}, configLibrary=${libraryKind}, pickerProfile=${pickerProfileKind}, pickerCA=${pickerTrust}`;
  let desktopHint: string | undefined;

  if (libraryKind === "broken" || libraryKind === "unsafe") {
    desktopLevel = "warn";
    desktopHint = "Inspect Claude Desktop configLibrary/_meta.json for corruption or unsafe permissions.";
  } else if (resolvedMode === "first-party" && (libraryKind === "gateway_ours" || libraryKind === "gateway_drifted")) {
    desktopLevel = "warn";
    desktopHint = "Desktop mode is first-party but configLibrary/_meta.json still selects a gateway profile; run `ocx claude desktop apply --first-party`.";
  } else if (pickerTrust === "untrusted") {
    desktopLevel = "warn";
    desktopHint = "Claude Desktop picker CA is not trusted in the OS store; run `ocx claude desktop picker trust`.";
  } else if (pickerProfileKind === "unsafe") {
    desktopLevel = "warn";
    desktopHint = "Claude Desktop picker profile is unreadable or unsafe; run `ocx claude desktop picker on`.";
  } else if (libraryKind === "not_installed" && pickerTrust === "not_configured") {
    desktopLevel = "info";
  }

  // 4) Configured SSH remote hosts (`claudeCode.remoteHosts`).
  const inspectRemoteFn = deps.inspectRemote ?? inspectRemoteHost;
  const configuredRemotes = Array.isArray(config.claudeCode?.remoteHosts) ? config.claudeCode.remoteHosts : [];
  const remoteHosts: ClaudeRemoteHostDoctorCheck[] = [];
  const legacy = configuredRemotes.length ? readLegacyTunnels(configDir) : new Map<string, number>();

  for (const item of configuredRemotes) {
    const { state: registryState, pid: tunnelPid } = observeClaudeRemoteTunnel(configDir, item.host);
    const tunnelAlive = tunnelPid !== null;
    const legacyPid = legacy?.get(item.host);
    const legacyUnknown = legacy === null || legacyPid !== undefined;
    const enabled = item.enabled !== false;

    let remoteProbe: RemoteInspectionResult | null = null;
    if (enabled) {
      remoteProbe = await inspectRemoteFn({
        host: item.host,
        remotePort: item.remotePort,
        configDir,
        timeoutMs: 4_000,
      });
    }

    let level: DoctorCheckLevel = "ok";
    const observedDown = registryState === "absent" && !legacyUnknown && remoteProbe?.ok && !remoteProbe.portForwardReachable;
    const tunnelStatus = tunnelAlive ? "live" : observedDown ? "stopped" : "unverified";
    const parts: string[] = [
      `port=${item.remotePort}`,
      `tunnel=${tunnelStatus === "live" ? `live(pid ${tunnelPid})` : tunnelStatus === "stopped" ? "stopped (confirmed)" : "unverified"}`,
    ];
    if (registryState === "unknown") parts.push("registry unverified");
    if (legacyUnknown) {
      parts.push(`legacy pidfile${legacyPid === undefined ? " unreadable" : ` (pid ${legacyPid})`}`);
    }
    let hint: string | undefined;

    if (!enabled) {
      level = "info";
      parts.push("disabled");
    } else if (!remoteProbe || !remoteProbe.ok) {
      level = "warn";
      const errMsg = remoteProbe && !remoteProbe.ok ? remoteProbe.message : "probe failed";
      parts.push(`ssh=${errMsg}`);
      if (!legacyUnknown) hint = `Check SSH BatchMode connectivity to ${item.host}, then re-sync with \`ocx claude remote add ${item.host}\`.`;
    } else {
      const issues: string[] = [];
      if (tunnelStatus === "stopped") issues.push("local tunnel stopped");
      else if (tunnelStatus === "unverified") issues.push("local tunnel unverified");
      if (!remoteProbe.portForwardReachable) issues.push("forward unreachable");
      else parts.push("forward=reachable");
      if (remoteProbe.caStatus === "drift") issues.push("CA drift");
      else if (remoteProbe.caStatus === "missing") issues.push("CA missing");
      if (remoteProbe.settingsKind !== "applied") {
        issues.push(`settings=${remoteProbe.settingsKind}`);
        if (remoteProbe.settingsKind === "stale") {
          if (!remoteProbe.tokenMatch) issues.push("token mismatch");
          if (!remoteProbe.portMatch) issues.push("port mismatch");
          if (!remoteProbe.noProxyCoversLoopback) issues.push("NO_PROXY missing loopback");
        }
      }
      if (issues.length === 0) {
        parts.push("ca=match", "settings=applied");
      } else {
        level = "warn";
        parts.push(issues.join(", "));
        if (tunnelStatus === "unverified") {
          if (!legacyUnknown) hint = unverifiedTunnelHint(item.host, false);
        } else if (remoteProbe.settingsKind === "foreign") {
          hint = `Remote ~/.claude/settings.json on ${item.host} contains a foreign proxy; clear it before re-running \`ocx claude remote add ${item.host}\`.`;
        } else if (remoteProbe.caStatus !== "match" || remoteProbe.settingsKind !== "applied") {
          hint = `Re-provision ${item.host} to clear CA/settings drift: \`ocx claude remote add ${item.host}\`.`;
        } else {
          hint = `Ensure OpenCodex is running so the reverse SSH tunnel to ${item.host} is active (\`ocx claude remote status ${item.host} --probe\`).`;
        }
      }
    }

    if (registryState === "unknown") {
      level = "warn";
      hint = "Check the managed child registry and verify the SSH process and forward before restarting.";
    }

    // A verified current child can coexist with a legacy tunnel on another port.
    if (legacyUnknown) {
      level = "warn";
      const legacyHint = unverifiedTunnelHint(item.host, true);
      hint = hint ? `${legacyHint} ${hint}` : legacyHint;
    }

    remoteHosts.push({
      host: item.host,
      remotePort: item.remotePort,
      enabled,
      tunnelAlive,
      tunnelPid,
      tunnelStatus,
      legacyPidfile: legacyUnknown ? "unverified" : "absent",
      probe: remoteProbe,
      level,
      detail: parts.join("; "),
      hint,
    });
  }

  const hints: string[] = [];
  for (const candidate of [interceptHint, settingsHint, desktopHint, ...remoteHosts.map(h => h.hint)]) {
    if (candidate && !hints.includes(candidate)) hints.push(candidate);
  }

  return {
    intercept: {
      eligible,
      proxyPort,
      connectListening: probe.connectListening,
      tlsListenerAlive: probe.tlsListenerAlive,
      routeRemoteDesktopAsCli,
      linkedChild,
      level: interceptLevel,
      detail: interceptDetail,
      hint: interceptHint,
    },
    settings: {
      kind: inspection.settings.kind,
      tokenMatch,
      portMatch,
      noProxyCoversLoopback: noProxyOk,
      level: settingsLevel,
      detail: settingsDetail,
      hint: settingsHint,
    },
    desktop: {
      resolvedMode,
      libraryKind,
      pickerProfileKind,
      pickerTrust,
      level: desktopLevel,
      detail: desktopDetail,
      hint: desktopHint,
    },
    remoteHosts,
    hints,
  };
}

function tagForLevel(level: DoctorCheckLevel): string {
  switch (level) {
    case "ok": return "ok    ";
    case "warn": return "[WARN]";
    case "fail": return "[FAIL]";
    case "info": return "--    ";
  }
}

/** Render the structured "Claude Desktop / CLI 1P & SSH Remote" section lines for `ocx doctor`. */
export function renderClaudeFirstPartyDoctorLines(report: ClaudeFirstPartyDoctorReport): string[] {
  const lines: string[] = [
    `  ${tagForLevel(report.intercept.level)} Intercept: ${report.intercept.detail}`,
    `  ${tagForLevel(report.settings.level)} ~/.claude/settings.json: ${report.settings.detail}`,
    `  ${tagForLevel(report.desktop.level)} Desktop configLibrary & picker: ${report.desktop.detail}`,
  ];
  if (report.remoteHosts.length === 0) {
    lines.push("  --     SSH remote hosts: none configured");
  } else {
    for (const remote of report.remoteHosts) {
      lines.push(`  ${tagForLevel(remote.level)} SSH remote ${remote.host}: ${remote.detail}`);
    }
  }
  return lines;
}
