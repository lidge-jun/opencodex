import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { runProbe } from "./run-probe";

/** Well-known resolvers. They are contacted only where the kernel has no route to them. */
const PUBLIC_TARGETS = [
  { type: "tcp", host: "1.1.1.1", port: 443 },
  { type: "tcp", host: "2606:4700:4700::1111", port: 443 },
] as const;

/** The kernel refused before it sent anything. A timeout or a reset is not in the list: a packet may have left. */
const REFUSED_BY_KERNEL = new Set(["ENETUNREACH", "EHOSTUNREACH", "EADDRNOTAVAIL", "EAFNOSUPPORT"]);

/** What the run does about connections to the outside, written into the results. */
export type EgressReport = {
  /** "host" means that nothing stops the engine from reaching the network. */
  mode: "network_namespace" | "host";
  blocked: boolean;
  /** Why the namespace is not in use. null when it is. */
  reason: string | null;
  probes: { target: string; outcome: string }[];
};

function routeDevices(): string[] {
  const lines = (path: string) => {
    try {
      return readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "");
    } catch (error) {
      // A kernel without IPv6 has no such file.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  return [
    ...lines("/proc/self/net/route").slice(1).map((line) => line.split(/\s+/)[0]!),
    ...lines("/proc/self/net/ipv6_route").map((line) => line.trim().split(/\s+/).pop()!),
  ];
}

/** True when this process has no interface and no route besides loopback. */
export function hasOnlyLoopback(): boolean {
  if (process.platform !== "linux") return false;
  const external = Object.values(networkInterfaces()).some((addresses) => addresses?.some((address) => !address.internal));
  return !external && routeDevices().every((device) => device === "lo");
}

/**
 * Runs a command as the same user in a network namespace that has only loopback. The privileges that
 * bring loopback up are dropped before the command starts, so it cannot change the namespace.
 */
export function namespaceCommand(argv: readonly string[]): string[] {
  const enter = 'ip link set lo up && exec setpriv --inh-caps=-all --ambient-caps=-all --pdeathsig TERM -- "$@"';
  return ["unshare", "--user", "--map-current-user", "--keep-caps", "--net", "--", "sh", "-c", enter, "sh", ...argv];
}

/** null when a network namespace can be used, otherwise the reason why not. */
export function namespaceUnavailableReason(): string | null {
  if (process.platform !== "linux") return "network namespaces exist only on Linux, this is " + process.platform;
  try {
    const result = Bun.spawnSync(namespaceCommand(["true"]), { stdin: "ignore" });
    if (result.exitCode === 0) return null;
    return result.stderr.toString().trim() || "unshare ended with code " + result.exitCode;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Runs a harness script again inside the namespace and returns its exit code. */
export async function runInNamespace(script: string, args: readonly string[]): Promise<number> {
  const proc = Bun.spawn(namespaceCommand([process.execPath, script, ...args]), { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  // The terminal sends Ctrl-C to both processes. This one has to stay until the other has ended.
  process.on("SIGINT", () => undefined);
  for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => proc.kill(signal));
  return await proc.exited;
}

async function probeEgress(): Promise<EgressReport> {
  if (!hasOnlyLoopback()) {
    // No probe is sent from here: it would reach the public network.
    const reason = namespaceUnavailableReason() ?? "the run was not started inside a network namespace";
    return { mode: "host", blocked: false, reason, probes: [] };
  }
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const loopback = { type: "tcp", host: "127.0.0.1", port: (server.address() as AddressInfo).port } as const;
  let outcomes: string[];
  try {
    outcomes = await runProbe([loopback, ...PUBLIC_TARGETS]);
  } finally {
    server.close();
  }
  const [control, ...results] = outcomes;
  // Without a working connection to compare with, a failure to connect would prove nothing.
  if (control !== "connected") throw new Error("The connection probe cannot even reach loopback: " + control);
  return {
    mode: "network_namespace",
    blocked: results.length === PUBLIC_TARGETS.length && results.every((outcome) => REFUSED_BY_KERNEL.has(outcome)),
    reason: null,
    probes: PUBLIC_TARGETS.map((target, index) => ({ target: target.host + " port " + target.port, outcome: results[index] ?? "missing" })),
  };
}

let checked: Promise<EgressReport> | null = null;

/** Checked once per harness process, because a process stays in its network namespace. */
export function checkEgress(): Promise<EgressReport> {
  return (checked ??= probeEgress());
}

export async function assertEgressBlocked(): Promise<void> {
  const report = await checkEgress();
  if (report.blocked) return;
  const cause = report.reason ?? report.probes.map((probe) => probe.target + ": " + probe.outcome).join(", ");
  throw new Error("Refusing to start an engine that could reach the public network (" + cause + "). Pass --allow-open-egress to accept that for this run");
}
