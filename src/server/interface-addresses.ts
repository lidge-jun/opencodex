import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

export function canonicalAddress(value: string): string {
  if (isIP(value) !== 6) return value;
  const [ip, zone] = value.split("%");
  const address = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  return zone ? `${address}%${zone}` : address;
}

/** The addresses of this machine's network interfaces, canonical; empty when they cannot be read. */
export function interfaceAddresses(read = networkInterfaces): string[] {
  try {
    return Object.entries(read()).flatMap(([name, entries]) => (entries ?? []).flatMap(entry => {
      const address = canonicalAddress(entry.address);
      if (entry.family !== "IPv6") return [address];
      const ip = address.replace(/%.*/, "");
      const aliases = [ip, `${ip}%${name}`];
      if (ip !== address) aliases.push(address);
      if (entry.scopeid) aliases.push(`${ip}%${entry.scopeid}`);
      return aliases;
    }));
  } catch {
    return [];
  }
}

export function isLocalInterfaceAddress(address: string): boolean {
  return interfaceAddresses().includes(canonicalAddress(address));
}
