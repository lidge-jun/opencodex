import { isValidRemoteSshHost } from "../claude/remote-tunnel";
import type { ClaudeRemoteHostView } from "../server/management/claude-remote-routes";
import { CliUsageError, runCliAction, runtimeRequest, type RuntimeApiDeps } from "./runtime-api";

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

const USAGE = `Usage:
  ocx claude remote add <host> [--port <remotePort>] [--no-provision] [--json]
  ocx claude remote remove <host> [--keep-remote-files] [--json]
  ocx claude remote list [--json]
  ocx claude remote status [<host>] [--probe] [--json]`;

function hasJsonFlag(args: readonly string[]): boolean {
  return args.includes("--json");
}

function parsePortOption(args: readonly string[]): { port?: number; rest: string[] } {
  const rest: string[] = [];
  let port: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--port") {
      const next = args[i + 1];
      if (!next || !/^\d+$/.test(next)) throw new CliUsageError("--port requires an integer port between 1 and 65535", USAGE);
      port = Number(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--port=")) {
      const value = arg.slice("--port=".length);
      if (!/^\d+$/.test(value)) throw new CliUsageError("--port requires an integer port between 1 and 65535", USAGE);
      port = Number(value);
      continue;
    }
    rest.push(arg);
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new CliUsageError("--port must be an integer between 1 and 65535", USAGE);
  }
  return { port, rest };
}

function formatHostLines(hosts: readonly ClaudeRemoteHostView[], interceptPort: number, interceptLive: boolean): string[] {
  if (hosts.length === 0) {
    return [
      `Claude SSH remote hosts (local intercept port ${interceptPort}, ${interceptLive ? "live" : "stopped"}): none configured.`,
      "Add one with: ocx claude remote add <ssh-host>",
    ];
  }
  const lines = [
    `Claude SSH remote hosts (local intercept port ${interceptPort}, ${interceptLive ? "live" : "stopped"}):`,
  ];
  for (const item of hosts) {
    const tunnelInfo = item.tunnel.pid
      ? `${item.tunnel.state} (pid ${item.tunnel.pid})`
      : item.tunnel.state;
    lines.push(`  - ${item.host}: remote 127.0.0.1:${item.remotePort} -> local 127.0.0.1:${item.tunnel.localProxyPort} [${tunnelInfo}]`);
    if (item.tunnel.lastError) {
      lines.push(`      last error: ${item.tunnel.lastError}`);
    }
    if (item.probe) {
      if (!item.probe.ok) {
        lines.push(`      probe: FAILED (${item.probe.reason}: ${item.probe.message})`);
      } else {
        lines.push(`      probe: forward=${item.probe.portForwardReachable ? "reachable" : "unreachable"}, settings=${item.probe.settingsKind}, ca=${item.probe.caStatus}, no_proxy=${item.probe.noProxyCoversLoopback ? "ok" : "missing_loopback"}`);
      }
    }
  }
  return lines;
}

export async function handleClaudeRemoteCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runCliAction(async () => {
    const sub = argv[0];
    if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
      console.log(USAGE);
      return;
    }
    const rest = argv.slice(1);
    const json = hasJsonFlag(rest);
    const withoutJson = rest.filter(arg => arg !== "--json");

    if (sub === "list") {
      if (withoutJson.length > 0) throw new CliUsageError(`Unexpected argument: ${withoutJson[0]}`, USAGE);
      const data = await runtimeRequest<{ ok: boolean; interceptPort: number; interceptLive: boolean; hosts: ClaudeRemoteHostView[] }>(
        "/api/claude-remote",
        { method: "GET" },
        deps,
      );
      if (json) printJson(data);
      else for (const line of formatHostLines(data.hosts, data.interceptPort, data.interceptLive)) console.log(line);
      return;
    }

    if (sub === "status") {
      const probe = withoutJson.includes("--probe");
      const positionals = withoutJson.filter(arg => arg !== "--probe");
      if (positionals.length > 1) throw new CliUsageError("Expected at most one <host> argument", USAGE);
      const host = positionals[0];
      if (host !== undefined && !isValidRemoteSshHost(host)) {
        throw new CliUsageError(`Invalid SSH host alias: ${host}`, USAGE);
      }
      const params = new URLSearchParams();
      if (host) params.set("host", host);
      if (probe) params.set("probe", "1");
      const query = params.toString();
      const data = await runtimeRequest<{ ok: boolean; interceptPort: number; interceptLive: boolean; hosts: ClaudeRemoteHostView[] }>(
        `/api/claude-remote/status${query ? `?${query}` : ""}`,
        { method: "GET" },
        deps,
      );
      if (json) printJson(data);
      else for (const line of formatHostLines(data.hosts, data.interceptPort, data.interceptLive)) console.log(line);
      return;
    }

    if (sub === "add") {
      const noProvision = withoutJson.includes("--no-provision");
      const { port, rest: positionals } = parsePortOption(withoutJson.filter(arg => arg !== "--no-provision"));
      if (positionals.length !== 1) throw new CliUsageError("Expected exactly one <host> argument", USAGE);
      const host = positionals[0]!;
      if (!isValidRemoteSshHost(host)) throw new CliUsageError(`Invalid SSH host alias: ${host}`, USAGE);
      const data = await runtimeRequest<{ ok: boolean; host: ClaudeRemoteHostView; provisioned: boolean }>(
        "/api/claude-remote",
        {
          method: "POST",
          body: JSON.stringify({ host, ...(port !== undefined ? { remotePort: port } : {}), provision: !noProvision }),
        },
        deps,
      );
      if (json) {
        printJson(data);
      } else {
        console.log(`Added remote Claude 1P host ${data.host.host} (remote 127.0.0.1:${data.host.remotePort} -> local 127.0.0.1:${data.host.tunnel.localProxyPort}).`);
        if (data.provisioned) {
          console.log("Provisioned ~/.opencodex-remote/ca.pem and ~/.claude/settings.json on remote host.");
        }
      }
      return;
    }

    if (sub === "remove" || sub === "rm") {
      const keepRemoteFiles = withoutJson.includes("--keep-remote-files");
      const positionals = withoutJson.filter(arg => arg !== "--keep-remote-files");
      if (positionals.length !== 1) throw new CliUsageError("Expected exactly one <host> argument", USAGE);
      const host = positionals[0]!;
      if (!isValidRemoteSshHost(host)) throw new CliUsageError(`Invalid SSH host alias: ${host}`, USAGE);
      const query = keepRemoteFiles ? "?deprovision=0" : "";
      const data = await runtimeRequest<{ ok: boolean; host: string; removed: boolean; deprovision?: { ok: boolean; message?: string } }>(
        `/api/claude-remote/${encodeURIComponent(host)}${query}`,
        { method: "DELETE" },
        deps,
      );
      if (json) {
        printJson(data);
      } else {
        console.log(`Removed remote Claude 1P host ${data.host}.`);
        if (data.deprovision && !data.deprovision.ok) {
          console.warn(`⚠ Remote cleanup warning: ${data.deprovision.message ?? "could not reach remote host"}`);
        }
      }
      return;
    }

    throw new CliUsageError(`Unknown subcommand: ${sub}`, USAGE);
  });
}
