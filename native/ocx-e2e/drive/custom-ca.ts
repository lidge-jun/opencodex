import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTemporaryFolder, removeTemporaryFolder } from "./guards";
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

const opensslConfig = (subjectAltName: string, commonName: string) => [
  "[req]",
  "distinguished_name = name",
  "prompt = no",
  "[name]",
  "CN = " + commonName,
  "[authority]",
  "basicConstraints = critical,CA:TRUE",
  "keyUsage = critical,keyCertSign",
  "subjectKeyIdentifier = hash",
  "[server]",
  "basicConstraints = critical,CA:FALSE",
  "extendedKeyUsage = serverAuth",
  "subjectAltName = " + subjectAltName,
  "",
].join("\n");

function openssl(cwd: string, args: string[]): void {
  const env = { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: cwd, OPENSSL_CONF: join(cwd, "openssl.cnf") };
  const result = Bun.spawnSync(["openssl", ...args], { cwd, env, stdin: "ignore" });
  if (result.exitCode !== 0) throw new Error("openssl " + args[0] + " failed: " + result.stderr.toString().trim());
}

/** Writes a throwaway authority (ca.pem) and a server certificate of it (server.pem, server.key) for the given name. */
export function createCertificates(folder: string, subjectAltName = "IP:127.0.0.1"): void {
  const config = join(folder, "openssl.cnf");
  writeFileSync(config, opensslConfig(subjectAltName, "OpenCodex parity harness"));
  const newKey = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes"];
  openssl(folder, ["req", "-x509", ...newKey, "-extensions", "authority", "-days", "1", "-keyout", "ca.key", "-out", "ca.pem"]);
  // LibreSSL can ignore -subj with prompt=no, making the leaf appear self-signed.
  writeFileSync(config, opensslConfig(subjectAltName, "127.0.0.1"));
  openssl(folder, ["req", "-new", ...newKey, "-keyout", "server.key", "-out", "server.csr"]);
  openssl(folder, [
    "x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-extfile", "openssl.cnf", "-extensions", "server", "-days", "1", "-out", "server.pem",
  ]);
}

const UNKNOWN_ISSUER = [
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT",
];
const CERTIFICATE_ERROR = /^(?:UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_|CERT_|ERR_TLS_CERT_)/;

/** Compares the attempts without and with the authority. null when only the authority made the difference. */
export function customCaProblem(without: string, withAuthority: string): string | null {
  if (without === "connected") return "the certificate was accepted without the authority";
  // Only this refusal can end because of the authority. A refused connection, for example, ends by itself.
  if (!UNKNOWN_ISSUER.includes(without)) return "the certificate was not refused for its unknown issuer without the authority: " + without;
  if (withAuthority === "connected") return null;
  if (CERTIFICATE_ERROR.test(withAuthority)) return "the certificate was refused with the authority: " + withAuthority;
  return "there was no answer about the certificate with the authority: " + withAuthority;
}

/** Rejects when a probe could not be run or stopped. That says nothing about certificates, and a process may be left. */
async function probeCustomCa(): Promise<CustomCaReport> {
  const report = (reason: string | null): CustomCaReport => ({ available: reason === null, variable: "NODE_EXTRA_CA_CERTS", reason });
  const folder = createTemporaryFolder("ocx-e2e-ca");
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
      const [without = "missing"] = await runProbe(target);
      const [withAuthority = "missing"] = await runProbe(target, { NODE_EXTRA_CA_CERTS: join(folder, "ca.pem") });
      return report(customCaProblem(without, withAuthority));
    } finally {
      await server.stop(true);
    }
  } finally {
    removeTemporaryFolder(folder);
  }
}

let checked: Promise<CustomCaReport> | null = null;

export function checkCustomCa(): Promise<CustomCaReport> {
  return (checked ??= probeCustomCa());
}
