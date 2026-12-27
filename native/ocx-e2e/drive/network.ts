import { createServer, type AddressInfo } from "node:net";
import { hasOnlyLoopback } from "./loopback";
import { runProbe } from "./run-probe";

/** Well-known resolvers. They are contacted only where the kernel has no route to them. */
const PUBLIC_TARGETS = [
  { type: "tcp", host: "1.1.1.1", port: 443 },
  { type: "tcp", host: "2606:4700:4700::1111", port: 443 },
] as const;

/** The kernel refused before it sent anything. A timeout or a reset is not in the list: a packet may have left. */
const REFUSED_BY_KERNEL = new Set(["ENETUNREACH", "EHOSTUNREACH", "EADDRNOTAVAIL", "EAFNOSUPPORT"]);

/** Whether every attempt was refused before a packet could leave. */
export function allRefusedByKernel(outcomes: readonly string[]): boolean {
  return outcomes.length === PUBLIC_TARGETS.length && outcomes.every((outcome) => REFUSED_BY_KERNEL.has(outcome));
}

/**
 * What the run does about connections to the outside, written into the results. This is about IP
 * connections. A Unix socket such as the system bus stays reachable, because it belongs to the file system.
 */
export type EgressReport = {
  /** With "host" nothing holds the engine back, except that the computer itself may be offline. */
  mode: "network_namespace" | "host";
  blocked: boolean;
  /** Why the namespace is not in use. null when it is. */
  reason: string | null;
  probes: { target: string; outcome: string }[];
};

/** Set inside the namespace, because a computer without a network looks the same from within. */
const MARKER = "OCX_E2E_NETWORK_NAMESPACE";

export function isInNamespace(): boolean {
  return process.env[MARKER] === "1" && hasOnlyLoopback();
}

/**
 * Runs a command as the same user in a network namespace that has only loopback. The privileges that
 * bring loopback up are dropped before the command starts, so it cannot change the namespace.
 */
export function namespaceCommand(argv: readonly string[]): string[] {
  const enter = 'ip link set lo up && export ' + MARKER + '=1 && exec setpriv --inh-caps=-all --ambient-caps=-all --pdeathsig TERM -- "$@"';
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

/**
 * Makes sure that a harness script runs where the public network is out of reach. Outside of a namespace
 * it runs the script again inside one and exits with that result.
 */
export async function requireNamespace(script: string, args: readonly string[]): Promise<void> {
  if (isInNamespace()) return;
  const reason = namespaceUnavailableReason();
  if (reason !== null) throw new Error("Cannot block the public network: " + reason + ". Pass --allow-open-egress to run without the block");
  const proc = Bun.spawn(namespaceCommand([process.execPath, script, ...args]), { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  // The terminal sends Ctrl-C to both processes. This one has to stay until the other has ended.
  process.on("SIGINT", () => undefined);
  for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => proc.kill(signal));
  process.exit(await proc.exited);
}

async function probeEgress(): Promise<EgressReport> {
  if (!isInNamespace()) {
    // A computer that is only offline does not count: its network can come back during the run.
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
    blocked: allRefusedByKernel(results),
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
