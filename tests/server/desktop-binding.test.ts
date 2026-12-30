import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPackageTreeIntegrityGuard } from "../../src/lib/package-tree-integrity";

test("fresh negative invalidates a cached healthy observation", () => {
  const boot = { device: 1n, inode: 2n, contentTimeNs: 3n, size: 4n };
  let inode = boot.inode;
  const guard = createPackageTreeIntegrityGuard(() => ({ ...boot, inode }), () => 10);
  expect(guard.status().ok).toBe(true);
  inode++;
  expect(guard.status(true).ok).toBe(false);
  expect(guard.status().ok).toBe(false);
});

test("the local read proof remains intact and desktop evidence requires a stable bound owner and package", () => {
  const dir = mkdtempSync(join(tmpdir(), "binding-"));
  try {
    writeFileSync(join(dir, "opencodex-catalog.json"), '{"models":[]}');
    const result = Bun.spawnSync([process.execPath, "--no-install", "-e", `
      import { createDesktopReadSigner } from "./src/server/desktop-binding";
      import { bindNativeCompatibilityOwner } from "./src/codex/desktop-compatibility/routing-binding";
      import { createPackageTreeIntegrityGuard } from "./src/lib/package-tree-integrity";
      import { managementPrincipal, requireManagementAuth } from "./src/server/management-auth";
      import { createLocalManagementReadCapability } from "./src/lib/local-management-capability";
      import { createLocalAttestationProof, LOCAL_ATTESTATION_PROOF_HEADER } from "./src/lib/local-management-attestation";
      import { createHash, createHmac, randomBytes } from "node:crypto";
      import assert from "node:assert/strict";
      const secret = randomBytes(32).toString("base64url");
      const main = { hostname: "100.64.0.42", port: 32117 };
      const host = main.hostname + ":" + main.port;
      const header = "x-opencodex-desktop-binding";
      for (const phase of ["healthy","restart","during","unreadable","foreign","other","missing","revoked","origin","hub","stale","port","off","unhealthy"]) {
        let reads = 0;
        const guard = createPackageTreeIntegrityGuard(() => {
          reads++;
          if (phase === "unreadable" && reads === 4) return null;
          const changed = phase === "restart" && reads >= 3 || phase === "during" && reads >= 4;
          return { device: 1n, inode: changed ? 7n : 2n, contentTimeNs: 3n, size: 4n };
        }, () => 10);
        guard.status();
        const config = phase === "hub" ? {runtimeRole:"hub",hub:{managementIngress:{enabled:true}}} : {};
        const release = bindNativeCompatibilityOwner({...main, config:phase==="foreign"?{}:config,
          loopbackPort:phase==="port"?main.port:32118});
        if (phase==="missing") release();
        const nonce = randomBytes(32).toString("base64url");
        const expiry = String(Date.now() + (phase==="stale"?-1:5000));
        const headers = new Headers({host, "x-opencodex-local-nonce":nonce, "x-opencodex-local-expires-at":expiry});
        if (phase!=="off") headers.set(header,"v1");
        if (phase==="origin") headers.set("origin","https://example.invalid");
        headers.set("x-opencodex-local-expected-pid", String(process.pid));
        headers.set("x-opencodex-local-capability",createLocalManagementReadCapability(
          secret,nonce,"GET","/api/system/memory",process.pid,main.port,Number(expiry)));
        const req = new Request("http://"+host+"/api/system/memory",{headers});
        const state = { available:false, reason:"offline" };
        const local = { pid:process.pid, port:main.port, attestationSecret:secret };
        const denied = requireManagementAuth(req,state,config,local);
        if (phase==="stale") {
          assert.ok(denied);
          release();
          continue;
        }
        assert.equal(denied,null);
        assert.equal(managementPrincipal(req,state,config,local),"local-read-capability");
        assert.ok(requireManagementAuth(new Request(req.url,{headers}),state,config,local));
        const proof = createLocalAttestationProof(secret,nonce,process.pid,main.port);
        const sign = createDesktopReadSigner(config, guard, secret);
        const pending = sign(req,Response.json({}),proof,main,phase!=="other",phase!=="unhealthy");
        if (phase==="revoked") release();
        const response = await pending;
        assert.equal(response.headers.get(LOCAL_ATTESTATION_PROOF_HEADER),proof);
        const digest = createHash("sha256").update('{"models":[]}').digest("hex");
        const payload = ["opencodex-desktop-binding-v1",nonce,expiry,process.pid,"main",main.hostname,
          main.port,"desktop","127.0.0.1",32118,digest].join("\\n");
        const expected = createHmac("sha256",secret).update(payload).digest("base64url");
        assert.equal(response.headers.get(header),phase==="healthy"?expected:null,phase);
        release();
      }
    `], { cwd: join(import.meta.dir, "../.."), env: { ...process.env, CODEX_HOME: dir } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
