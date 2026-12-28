/** Real proxy, disposable child binaries. Each child independently reports its PID before sleeping. */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../../src/server";
import { defaultAcpSpawn } from "../../src/adapters/acp-core/process";
import { defaultAgyAcpSpawn } from "../../src/adapters/agy-acp/process";
import { defaultCursorAcpSpawn } from "../../src/adapters/cursor-acp/process";
import { StepCliSession } from "../../src/adapters/step-cli/session";
import { createLinkSupervisor } from "../../src/link/supervisor";
import { createSshRunner } from "../../src/link/ssh-runner";
import { createRouteProofRegistry } from "../../src/link/route-proof";
import { INTERNAL_DEADLINE_MS } from "./test-budget";

const [mode, marker] = process.argv.slice(2) as [string, string];
const cwd = process.env.OPENCODEX_HOME!;
const server = startServer(0);
if (mode === "spawn") {
  const args = (name: string) => ["-e", `require("node:fs").writeFileSync(${JSON.stringify(join(cwd, name))}, String(process.pid)); setTimeout(() => {}, 90000)`];
  const env = { PATH: process.env.PATH ?? "" };
  for (const [name, spawn] of Object.entries({ acp: defaultAcpSpawn, agy: defaultAgyAcpSpawn, cursor: defaultCursorAcpSpawn })) {
    spawn(process.execPath, args(name), { cwd, env });
  }
  void StepCliSession.open({
    binary: process.execPath, args: args("step"), env, cwd, handshakeTimeoutMs: 60_000, requestTimeoutMs: 60_000,
    reverseRequestHoldMs: 60_000, idleTimeoutMs: 60_000, killGraceMs: 10,
  }, { onEvent() {} }).catch(error => { console.error(error); process.exitCode = 1; });
  // The next server has neither link in its store. Recovery must enumerate the registry itself.
  const link = { alias: "pen-alpha", direction: "hub-initiated" as const, hostKeyFingerprint: null, apiKeyId: "test", createdAt: new Date().toISOString() };
  const runner = createSshRunner();
  let tunnels = 0;
  const supervisor = createLinkSupervisor({
    readStore: () => ({ version: 1, listenerPort: 19001, links: [
      { ...link, id: "lnk_0123456789abcdef", tunnelPort: 19002 },
      { ...link, id: "lnk_1123456789abcdef", tunnelPort: 19003, routes: ["lan", link.alias] },
    ] }),
    routeProof: createRouteProofRegistry({ generationOf: () => undefined }),
    runner: {
      async run(argv) {
        return { code: 0, stdout: argv.at(-1) === "echo ocx-link-probe" ? "ocx-link-probe\n" : "", stderr: "OpenSSH_9.6p1" };
      },
      spawnTunnel(_argv, options) { return runner.spawnTunnel([process.execPath, ...args("ssh" + ++tunnels)], options); },
    },
  });
  supervisor.start();
  const deadline = Date.now() + INTERNAL_DEADLINE_MS;
  while (!["acp", "agy", "cursor", "step", "ssh1", "ssh2"].every(name => existsSync(join(cwd, name)))) {
    if (Date.now() > deadline) throw new Error("child readiness deadline");
    await Bun.sleep(10);
  }
}
writeFileSync(marker, String(server.port));
