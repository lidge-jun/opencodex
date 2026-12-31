import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

export function canonicalAddress(value: string): string {
  return isIP(value) === 6 ? new URL(`http://[${value.split("%")[0]}]/`).hostname.slice(1, -1) : value;
}

/** The addresses of this machine's network interfaces, canonical; empty when they cannot be read. */
export function interfaceAddresses(): string[] {
  try {
    return Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).map(entry => canonicalAddress(entry.address)));
  } catch {
    return [];
  }
}

export function isLocalInterfaceAddress(address: string): boolean {
  return interfaceAddresses().includes(canonicalAddress(address));
}
