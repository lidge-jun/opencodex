/** Real proxy, disposable child binaries. Each child independently reports its PID before sleeping. */
import { existsSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { startServer } from "../../src/server";
import { defaultAcpSpawn } from "../../src/adapters/acp-core/process";
import { defaultAgyAcpSpawn } from "../../src/adapters/agy-acp/process";
import { defaultCursorAcpSpawn } from "../../src/adapters/cursor-acp/process";
import { StepCliSession } from "../../src/adapters/step-cli/session";
import { createLinkSupervisor } from "../../src/link/supervisor";
import { createSshRunner } from "../../src/link/ssh-runner";
import { createRouteProofRegistry } from "../../src/link/route-proof";
import { spawnOwnedNode } from "../../src/runtime/owned-processes";
import { SERVER_BUDGET_MS } from "./test-budget";

const [mode, marker] = process.argv.slice(2) as [string, string];
const cwd = process.env.OPENCODEX_HOME!;
/** Longer than any test may run. A child that ended by itself would look like one that recovery stopped. */
const CHILD_LIFETIME_MS = 600_000;
const server = startServer(0);
if (mode === "spawn") {
  // The rename publishes a complete PID, so a reader that sees the file never reads an empty one.
  const args = (name: string) => {
    const path = JSON.stringify(join(cwd, name));
    return ["-e", `const fs = require("node:fs"); fs.writeFileSync(${path} + ".tmp", String(process.pid)); fs.renameSync(${path} + ".tmp", ${path}); setTimeout(() => {}, ${CHILD_LIFETIME_MS})`];
  };
  const env = { PATH: process.env.PATH ?? "" };
  for (const [name, spawn] of Object.entries({ acp: defaultAcpSpawn, agy: defaultAgyAcpSpawn, cursor: defaultCursorAcpSpawn })) {
    spawn(process.execPath, args(name), { cwd, env });
  }
  const expected = ["acp", "agy", "cursor", "step", "ssh1", "ssh2"];
  if (process.platform === "win32") {
    // The adapters detach only on POSIX. Windows ends their children with this server, so recovery needs some that stay.
    for (const kind of ["ssh", "cli", "acp"] as const) {
      const name = "detached-" + kind;
      spawnOwnedNode(kind, () => spawn(process.execPath, args(name), { cwd, env, detached: true, stdio: "ignore", windowsHide: true }));
      expected.push(name);
    }
  }
  void StepCliSession.open({
    binary: process.execPath, args: args("step"), env, cwd, handshakeTimeoutMs: CHILD_LIFETIME_MS, requestTimeoutMs: CHILD_LIFETIME_MS,
    reverseRequestHoldMs: CHILD_LIFETIME_MS, idleTimeoutMs: CHILD_LIFETIME_MS, killGraceMs: 10,
  }, { onEvent() {} }).catch(error => { console.error(error); process.exitCode = 1; });
  // The next server has neither link in its store. Recovery must enumerate the registry itself.
  const link = { alias: "pen-alpha", direction: "hub-initiated" as const, hostKeyFingerprint: null, apiKeyId: "test", createdAt: new Date().toISOString() };
  const runner = createSshRunner();
  let tunnels = 0;
  const startedAt = Date.now();
  const supervisor = createLinkSupervisor({
    // These tunnels never become ready. A clock that stands still keeps the supervisor from replacing them.
    now: () => startedAt,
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
  // The test waits SERVER_BUDGET_MS for the whole start, so this never ends a start that is still in time.
  const deadline = Date.now() + SERVER_BUDGET_MS;
  while (!expected.every(name => existsSync(join(cwd, name)))) {
    if (Date.now() > deadline) throw new Error("child readiness deadline");
    await Bun.sleep(10);
  }
}
writeFileSync(marker, String(server.port));
