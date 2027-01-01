import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { LIVE_PORT } from "./guards";

/** The contents of /proc/self/net/route and /proc/self/net/ipv6_route. */
export interface RouteTables {
  ipv4: string;
  ipv6: string;
}

/** The first table starts with a heading and names the device first. The second has no heading and names it last. */
export function routeDevices({ ipv4, ipv6 }: RouteTables): string[] {
  const rows = (table: string) => table.split("\n").map((line) => line.trim().split(/\s+/)).filter((row) => row[0] !== "");
  return [...rows(ipv4).slice(1).map((row) => row[0]!), ...rows(ipv6).map((row) => row.at(-1)!)];
}

function readTable(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    // A kernel without IPv6 has no table for it.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** True when this process has no address and no route besides loopback. Always false where that cannot be read. */
export function hasOnlyLoopback(): boolean {
  if (process.platform !== "linux") return false;
  const external = Object.values(networkInterfaces()).some((addresses) => addresses?.some((address) => !address.internal));
  const devices = routeDevices({ ipv4: readTable("/proc/self/net/route"), ipv6: readTable("/proc/self/net/ipv6_route") });
  return !external && devices.every((device) => device === "lo");
}

/** Set inside the namespace, because a computer without a network looks the same from within. */
export const NAMESPACE_MARKER = "OCX_E2E_NETWORK_NAMESPACE";

export function isInNamespace(): boolean {
  return process.env[NAMESPACE_MARKER] === "1" && hasOnlyLoopback();
}

/** A port that is free right now. The kernel can also offer the user's own port, which is skipped. */
export function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to allocate loopback port")));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolvePort(port === LIVE_PORT ? allocateLoopbackPort() : port);
      });
    });
  });
}
