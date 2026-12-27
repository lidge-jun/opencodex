import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allocateLoopbackPort } from "./loopback";
import { runProbe } from "./run-probe";

/**
 * Whether a process of this Bun version can be made to trust a throwaway certificate authority through
 * its environment alone, without a change to the system's trust store. An HTTPS fixture depends on that.
 */
export type CustomCaReport = {
  available: boolean;
  variable: "NODE_EXTRA_CA_CERTS";
  /** null when available. */
  reason: string | null;
};

const OPENSSL_CONFIG = [
  "[req]",
  "distinguished_name = name",
  "prompt = no",
  "[name]",
  "CN = OpenCodex parity harness",
  "[authority]",
  "basicConstraints = critical,CA:TRUE",
  "keyUsage = critical,keyCertSign",
  "subjectKeyIdentifier = hash",
  "[server]",
  "basicConstraints = critical,CA:FALSE",
  "extendedKeyUsage = serverAuth",
  "subjectAltName = IP:127.0.0.1",
  "",
].join("\n");

function openssl(cwd: string, args: string[]): void {
  const env = { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: cwd, OPENSSL_CONF: join(cwd, "openssl.cnf") };
  const result = Bun.spawnSync(["openssl", ...args], { cwd, env, stdin: "ignore" });
  if (result.exitCode !== 0) throw new Error("openssl " + args[0] + " failed: " + result.stderr.toString().trim());
}

function createCertificates(folder: string): void {
  writeFileSync(join(folder, "openssl.cnf"), OPENSSL_CONFIG);
  const newKey = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  openssl(folder, ["req", "-x509", ...newKey, "-extensions", "authority", "-days", "1", "-keyout", "ca.key", "-out", "ca.pem"]);
  openssl(folder, ["req", "-new", ...newKey, "-subj", "/CN=127.0.0.1", "-keyout", "server.key", "-out", "server.csr"]);
  openssl(folder, [
    "x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-extfile", "openssl.cnf", "-extensions", "server", "-days", "1", "-out", "server.pem",
  ]);
}

/** Rejects when a probe could not be run or stopped. That says nothing about certificates, and a process may be left. */
async function probeCustomCa(): Promise<CustomCaReport> {
  const report = (reason: string | null): CustomCaReport => ({ available: reason === null, variable: "NODE_EXTRA_CA_CERTS", reason });
  const folder = mkdtempSync(join(tmpdir(), "ocx-e2e-ca-"));
  try {
    try {
      createCertificates(folder);
    } catch (error) {
      // For example a computer without openssl.
      return report(error instanceof Error ? error.message : String(error));
    }
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: await allocateLoopbackPort(),
      tls: { cert: readFileSync(join(folder, "server.pem"), "utf8"), key: readFileSync(join(folder, "server.key"), "utf8") },
      fetch: () => new Response("ok"),
    });
    try {
      const target = [{ type: "https" as const, url: "https://127.0.0.1:" + server.port + "/" }];
      const [without] = await runProbe(target);
      if (without === "connected") return report("the certificate was accepted without the authority");
      const [withAuthority] = await runProbe(target, { NODE_EXTRA_CA_CERTS: join(folder, "ca.pem") });
      return report(withAuthority === "connected" ? null : "the certificate was refused with the authority: " + withAuthority);
    } finally {
      await server.stop(true);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

let checked: Promise<CustomCaReport> | null = null;

export function checkCustomCa(): Promise<CustomCaReport> {
  return (checked ??= probeCustomCa());
}
