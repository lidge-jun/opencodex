import { expect, test } from "bun:test";
import { inspectOrchestratedServingIdentity } from "../../src/update/orchestrated-identity";
import { inspectLiveOrchestratedIdentity } from "../../src/update/orchestrated-live-identity";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { LOCAL_ATTESTATION_CHALLENGE_HEADER, LOCAL_ATTESTATION_PROOF_HEADER, createLocalAttestationProof } from "../../src/lib/local-management-attestation";
import { repoPath } from "../helpers/repo-root";

// Absolute on the running platform: a POSIX-only fixture is not absolute-and-native on Windows.
const fixtureRoot = process.platform === "win32" ? "C:\\fixture" : "/fixture";
const command = [join(fixtureRoot, "bun"), join(fixtureRoot, "install", "src", "cli", "index.ts")];
const recordFor = (parts: readonly string[]) => JSON.stringify({ pid: 22, port: 10101, hostname: "127.0.0.1", attestationSecret: "a".repeat(43), command: parts });
const record = recordFor(command);
const base = {
  readRecord: () => ({ kind: "record" as const, raw: record }),
  prove: async () => "proven" as const,
  probeConfigured: async () => "dead" as const,
  realpath: (path: string) => path,
};
const withCommand = (parts: readonly string[]) => ({ ...base, readRecord: () => ({ kind: "record" as const, raw: recordFor(parts) }) });

test("identity requires a stable, attested runtime record", async () => {
  expect(await inspectOrchestratedServingIdentity(base)).toMatchObject({ kind: "live", servingRoot: join(fixtureRoot, "install"), runtime: { pid: 22, command } });
  for (const proof of ["refuted", "indeterminate"] as const) {
    expect(await inspectOrchestratedServingIdentity({ ...base, prove: async () => proof })).toEqual({ kind: "unknown" });
  }
  let count = 0;
  expect(await inspectOrchestratedServingIdentity({ ...base, readRecord: () => ({ kind: "record", raw: ++count === 1 ? record : record + " " }) })).toEqual({ kind: "unknown" });
  expect(await inspectOrchestratedServingIdentity({ ...base, readRecord: () => ({ kind: "record", raw: JSON.stringify({ pid: 22, port: 10101, hostname: "127.0.0.1", command }) }) })).toEqual({ kind: "unknown" });
  // The source must be exactly <root>/src/cli/index.ts; a dotted form is concatenated so join cannot collapse it.
  const dotted = [fixtureRoot, "install", "src", "x", "..", "cli", "index.ts"].join(sep);
  for (const source of [join(fixtureRoot, "install", "src", "cli", "other.ts"), dotted]) {
    expect(await inspectOrchestratedServingIdentity(withCommand([command[0], source]))).toEqual({ kind: "unknown" });
  }
  if (process.platform === "win32") {
    // Windows accepts both separators, so a launcher-reported "C:/..." entry is the same install.
    expect(await inspectOrchestratedServingIdentity(withCommand([command[0], command[1].replaceAll("\\", "/")])))
      .toMatchObject({ kind: "live", servingRoot: "C:/fixture/install", runtime: { pid: 22 } });
  }
});

test("only a missing record plus a dead configured listener proves absence", async () => {
  const absent = { ...base, readRecord: () => ({ kind: "missing" as const }) };
  expect(await inspectOrchestratedServingIdentity(absent)).toEqual({ kind: "absent" });
  expect(await inspectOrchestratedServingIdentity({ ...absent, probeConfigured: async () => "unknown" })).toEqual({ kind: "unknown" });
  expect(await inspectOrchestratedServingIdentity({ ...absent, probeConfigured: async () => "live" })).toEqual({ kind: "unknown" });
  expect(await inspectOrchestratedServingIdentity({ ...base, readRecord: () => ({ kind: "unreadable" }) })).toEqual({ kind: "unknown" });
});

test("an attested legacy record refuses a proven executable mismatch without guessing its install root", async () => {
  const legacy = JSON.stringify({ pid: 22, port: 10101, hostname: "127.0.0.1", attestationSecret: "a".repeat(43) });
  const deps = { ...base, readRecord: () => ({ kind: "record" as const, raw: legacy }) };
  expect(await inspectOrchestratedServingIdentity({ ...deps, legacyExecutableDiffers: async () => true })).toEqual({ kind: "mismatch" });
  expect(await inspectOrchestratedServingIdentity({ ...deps, legacyExecutableDiffers: async () => false })).toEqual({ kind: "unknown" });
});

test.each(["ownership", "version", "admission"] as const)("a just-bound listener can drop the first %s probe", async stage => {
  const home = mkdtempSync(join(tmpdir(), "ocx-identity-retry-"));
  const hostname = "127.0.0.1", pid = process.pid, secret = "a".repeat(43);
  const attempts = { ownership: 0, version: 0 };
  const drop = stage === "version" ? "version" : "ownership";
  const server = createServer((request, response) => {
    const challenge = request.headers[LOCAL_ATTESTATION_CHALLENGE_HEADER];
    const probe = challenge ? "ownership" : "version";
    if (++attempts[probe] === 1 && probe === drop) {
      request.socket.destroy();
      return;
    }
    if (typeof challenge === "string") {
      response.setHeader(LOCAL_ATTESTATION_PROOF_HEADER, createLocalAttestationProof(secret, challenge, pid, request.socket.localPort!));
    }
    const reply = () => response.end(JSON.stringify({ service: "opencodex", pid, version: "2.1.0" }));
    if (stage === "admission") setTimeout(reply, 1_200);
    else reply();
  });
  try {
    await once(server.listen(0, hostname), "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP listener");
    const { port } = address;
    writeFileSync(join(home, "ocx.pid"), String(pid));
    writeFileSync(join(home, "config.json"), JSON.stringify({ hostname, port }));
    writeFileSync(join(home, "runtime-port.json"), JSON.stringify({ pid, port, hostname, attestationSecret: secret, command: [home] }));
    if (stage === "ownership") {
      expect(await inspectLiveOrchestratedIdentity(home, { hostname, port })).toMatchObject({ kind: "live", runtime: { pid } });
    } else {
      const admission = stage === "admission";
      const child = Bun.spawn([process.execPath, repoPath("src/update/orchestrated-identity-probe-entry.ts"), "__update-orchestrated-identity"], {
        env: { ...process.env, OPENCODEX_HOME: home, OCX_PROBE_TIMEOUT_MS: "2000",
          OCX_IDENTITY_INSTALLER: admission ? "npm" : "", OCX_IDENTITY_TARGET: admission ? "2.2.0" : "" },
        stdout: "pipe",
      });
      const result = await new Response(child.stdout).json();
      expect(await child.exited).toBe(0);
      expect(result).toMatchObject({ kind: "live", runtime: { pid } });
      if (admission) {
        expect(result.planToken).toBeString();
        expect(attempts.version).toBe(0);
      } else {
        expect(result.healthVersion).toBe("2.1.0");
      }
    }
    expect(attempts[drop]).toBe(2);
  } finally { server.close(); rmSync(home, { recursive: true, force: true }); }
}, 15_000);

test("a real temporary listener proves its record and a replacement record is refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-orchestrated-identity-"));
  const source = join(root, "install", "src", "cli", "index.ts");
  mkdirSync(join(root, "install", "src", "cli"), { recursive: true });
  writeFileSync(source, "fixture");
  const secret = "a".repeat(43), recordPath = join(root, "runtime-port.json");
  let replace = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const challenge = request.headers.get(LOCAL_ATTESTATION_CHALLENGE_HEADER);
    if (replace) writeFileSync(recordPath, JSON.stringify({ pid: process.pid, port: server.port, hostname: "127.0.0.1", attestationSecret: secret, command: [process.execPath, source], changed: true }));
    const proof = challenge ? createLocalAttestationProof(secret, challenge, process.pid, server.port!) : null;
    return Response.json({ service: "opencodex", status: "ok", pid: process.pid, version: "2.0.0" }, { headers: proof ? { [LOCAL_ATTESTATION_PROOF_HEADER]: proof } : {} });
  } });
  try {
    writeFileSync(recordPath, JSON.stringify({ pid: process.pid, port: server.port, hostname: "127.0.0.1", attestationSecret: secret, command: [process.execPath, source] }));
    expect(await inspectLiveOrchestratedIdentity(root, { port: server.port!, hostname: "127.0.0.1" })).toMatchObject({ kind: "live", runtime: { pid: process.pid } });
    replace = true;
    expect(await inspectLiveOrchestratedIdentity(root, { port: server.port!, hostname: "127.0.0.1" })).toEqual({ kind: "unknown" });
  } finally { server.stop(true); rmSync(root, { recursive: true, force: true }); }
});
