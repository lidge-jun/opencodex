import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { basename, join } from "node:path";
import { startServer } from "../../src/server";
import { writeRuntimePort } from "../../src/config/process-state";
import { createLocalAdminTokenProof, createLocalAttestationProof, createLocalAttestationSecret } from "../../src/lib/local-management-attestation";
import { runtimeOwnerScope } from "../../src/config/process-state";
import { packageVersion } from "../../src/lib/package-version";
import { STATE_MANIFEST_FILENAME, writeStateManifest } from "../../src/state/manifest";
import { homeInspectionEnded } from "../../src/server/management/state-inspection-job";
import { keepNote, CONTROLLER_FILES, launchBootProbation, removeOlderCopies, stageProbationController } from "../../src/update/boot-probation-launch.mjs";
import { evaluateProbation, type ProbationRequest } from "../../src/update/boot-probation.mjs";
import { readNotes, readPresence, sampleProxy } from "../../src/update/boot-probation-probe.mjs";
import * as activation from "../../src/update/activation-journal.mjs";
import { observedInstallIdentity } from "../../src/update/lkg.mjs";
import { ATTEMPT, BUILD, HOME_ID, OLD, probationHome, UPDATER } from "../helpers/boot-probation";
import { repoPath } from "../helpers/repo-root";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const TOKEN = "ocx_admin_" + "a".repeat(43);

describe("one look at a running proxy", () => {
  let home: TempHome;
  beforeEach(() => { home = createTempHome("ocx-probation-probe-"); });
  afterEach(async () => { await homeInspectionEnded(); await home.removeAfterBackgroundWork(); });

  test("a real proxy passes every condition with what it answers", async () => {
    writeFileSync(home.path("config.json"), JSON.stringify({ port: 0, defaultProvider: "p", providers: { p: { adapter: "openai-chat", baseUrl: "https://p.example/v1", apiKey: "k" } } }));
    writeStateManifest({ version: packageVersion() });
    const secret = createLocalAttestationSecret();
    const server = startServer(0, { localAttestationSecret: secret });
    try {
      writeRuntimePort({ pid: process.pid, port: server.port!, hostname: "0.0.0.0", attestationSecret: secret });
      const presence = readPresence(home.root);
      expect(presence).toMatchObject({ kind: "running", pid: process.pid });
      const sample = await sampleProxy(home.root, presence, { env: {} });
      const { homeId } = JSON.parse(readFileSync(home.path(STATE_MANIFEST_FILENAME), "utf8"));
      const verdict = evaluateProbation(sample, { version: packageVersion(), buildSha: BUILD, homeId, previous: OLD, configBefore: "readable" });
      // This checkout has no package contract and so no commit. Everything else holds.
      expect(verdict.reasons).toEqual(["wrong_build"]);
      expect(sample.selfCheck?.body.pipeline).toMatchObject({ ok: true });
      // The secret of another home proves nothing, so that listener is not even asked for more.
      const foreign = await sampleProxy(home.root, { ...presence, secret: createLocalAttestationSecret() }, { env: {} });
      expect(foreign).toMatchObject({ attested: false, management: null, selfCheck: null });
    } finally { await server.stop(true); }
  });

  test("the token never reaches a listener that took the port after the proof", async () => {
    writeFileSync(home.path("admin-api-token"), TOKEN);
    const secret = createLocalAttestationSecret(), received: string[] = [], sockets: Socket[] = [];
    let port = 0;
    const listener: Server = createServer(socket => {
      const connection = sockets.push(socket);
      socket.on("error", () => {});
      socket.on("data", chunk => {
        const text = chunk.toString("latin1");
        received.push(connection + ":" + text);
        const challenge = /x-opencodex-attestation-challenge: (\S+)/i.exec(text)?.[1];
        if (!challenge) return;
        const body = JSON.stringify({ status: "ok", pid: process.pid });
        // The proven proxy goes away right after its answer. Whoever answers a new connection is somebody else.
        socket.end("HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: " + body.length + "\r\nx-opencodex-attestation-proof: "
          + createLocalAttestationProof(secret, challenge, process.pid, port) + "\r\nx-opencodex-attestation-admin-token: "
          + createLocalAdminTokenProof(secret, challenge, process.pid, port, TOKEN) + "\r\n\r\n" + body);
      });
    });
    await new Promise<void>(done => listener.listen(0, "127.0.0.1", done));
    port = (listener.address() as { port: number }).port;
    try {
      const sample = await sampleProxy(home.root, { kind: "running", pid: process.pid, startId: null, identityMatches: true, port, hostname: "", secret }, { env: {} });
      expect(sample).toMatchObject({ attested: true, hasToken: true, management: null, selfCheck: null, ready: null });
      expect(received.join("\n")).not.toContain(TOKEN);
      expect(sockets).toHaveLength(1);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise(done => listener.close(done));
    }
  });

  test.skipIf(!Object.values(networkInterfaces()).flat().some(entry => entry!.address === "::1"))(
    "another listener on the same port of another address does not hide the proxy", async () => {
      writeFileSync(home.path("config.json"), JSON.stringify({ port: 0, defaultProvider: "p", providers: { p: { adapter: "openai-chat", baseUrl: "https://p.example/v1", apiKey: "k" } } }));
      const secret = createLocalAttestationSecret(), received: string[] = [];
      const server = startServer(0, { localAttestationSecret: secret });
      const other = createServer(socket => {
        socket.on("error", () => {});
        socket.on("data", chunk => { received.push(chunk.toString("latin1")); socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n"); });
      });
      try {
        await new Promise<void>((done, failed) => { other.once("error", failed); other.listen({ port: server.port!, host: "::1", ipv6Only: true }, done); });
        writeRuntimePort({ pid: process.pid, port: server.port!, hostname: "proxy.home", attestationSecret: secret });
        const at = (...addresses: string[]) => sampleProxy(home.root, readPresence(home.root), {
          env: {}, resolveName: async () => addresses.map(address => ({ address, family: address === "::1" ? 6 : 4 })),
        });
        for (const addresses of [["::1", "127.0.0.1"], ["127.0.0.1", "::1"]]) {
          expect(await at(...addresses)).toMatchObject({ attested: true, health: { status: 200 }, management: { status: 200 }, selfCheck: { status: 200 } });
        }
        // Alone, it is what the look reports, and it was never shown the token.
        expect(await at("::1")).toMatchObject({ local: true, attested: false, health: { status: 404 }, management: null });
        expect(received).toHaveLength(2);
        expect(received.join("\n")).not.toContain(readFileSync(home.path("admin-api-token"), "utf8").trim());
      } finally {
        await new Promise(done => other.close(done));
        await server.stop(true);
      }
    });

  test("only an address of this machine is asked, by every name it has", async () => {
    const secret = createLocalAttestationSecret();
    const listener = createServer(socket => { socket.destroy(); });
    await new Promise<void>(done => listener.listen(0, "127.0.0.1", done));
    const { port } = listener.address() as { port: number };
    const at = (hostname: string) => sampleProxy(home.root, { kind: "running", pid: process.pid, startId: null, identityMatches: true, port, hostname, secret }, { env: {} });
    try {
      // The last two are reserved for documentation and for names that never resolve.
      for (const hostname of ["192.0.2.1", "2001:db8::1", "proxy.invalid"]) expect(await at(hostname)).toMatchObject({ local: false, health: null });
      const own = Object.values(networkInterfaces()).flat().map(entry => entry!.address);
      for (const hostname of ["localhost", "127.0.0.1", "[::1]", ...own]) expect(await at(hostname)).toMatchObject({ local: true, attested: false });
    } finally { await new Promise(done => listener.close(done)); }
  });

  test("a token the proxy does not know, left in this environment, is not a refusal by the new version", async () => {
    writeFileSync(home.path("config.json"), JSON.stringify({ port: 0, defaultProvider: "p", providers: { p: { adapter: "openai-chat", baseUrl: "https://p.example/v1", apiKey: "k" } } }));
    const secret = createLocalAttestationSecret();
    const server = startServer(0, { localAttestationSecret: secret });
    try {
      // Every spelling of "all addresses" is dialled on loopback, as elsewhere.
      writeRuntimePort({ pid: process.pid, port: server.port!, hostname: "00.0.0.0", attestationSecret: secret });
      const sample = await sampleProxy(home.root, readPresence(home.root), { env: { OPENCODEX_ADMIN_AUTH_TOKEN: "old" } });
      expect(sample).toMatchObject({ attested: true, hasToken: true, management: { status: 200 }, selfCheck: { status: 200 } });
    } finally { await server.stop(true); }
  });

  test("a token file from before proves nothing when the proxy uses the token of its service", async () => {
    writeFileSync(home.path("admin-api-token"), TOKEN);
    const secret = createLocalAttestationSecret(), saved = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "service-token";
    const server = startServer(0, { localAttestationSecret: secret });
    try {
      writeRuntimePort({ pid: process.pid, port: server.port!, hostname: "127.0.0.1", attestationSecret: secret });
      const presence = readPresence(home.root);
      const sample = await sampleProxy(home.root, presence, { env: {} });
      expect(sample).toMatchObject({ attested: true, hasToken: false, management: null, selfCheck: null });
      const expected = { version: packageVersion(), buildSha: BUILD, homeId: HOME_ID, previous: OLD };
      expect(evaluateProbation(sample, expected).checks.find(check => check.name === "management")).toEqual({ name: "management", ok: null, reason: "no_token" });
      expect(await sampleProxy(home.root, presence, { env: { OPENCODEX_ADMIN_AUTH_TOKEN: "service-token" } })).toMatchObject({ hasToken: true, management: { status: 200 } });
    } finally {
      if (saved === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN; else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = saved;
      await server.stop(true);
    }
  });

  test("a record without a living process is not a running proxy", async () => {
    expect(readPresence(home.root)).toEqual({ kind: "absent" });
    writeFileSync(home.path("runtime-port.json"), "{ damaged");
    expect(readPresence(home.root)).toEqual({ kind: "unreadable" });
    writeFileSync(home.path("runtime-port.json"), JSON.stringify({ pid: 4242, port: 1, startTime: "x", ownerScope: runtimeOwnerScope() }));
    const gone = readPresence(home.root, { holder: { kill: () => { throw Object.assign(new Error(), { code: "ESRCH" }); } } });
    expect(gone).toMatchObject({ kind: "gone", pid: 4242 });
    expect(await sampleProxy(home.root, gone)).toMatchObject({ attested: false, health: null });
  });
});

describe("starting the controller", () => {
  let dirs: ReturnType<typeof probationHome>, sourceRoot: string, request: ProbationRequest;
  const module = activation as any;
  beforeEach(() => {
    dirs = probationHome();
    sourceRoot = join(dirs.root, "src");
    for (const file of CONTROLLER_FILES) {
      mkdirSync(join(sourceRoot, file, ".."), { recursive: true });
      writeFileSync(join(sourceRoot, file), readFileSync(repoPath("src/" + file)));
    }
    request = { schema: 1, attempt: ATTEMPT, home: dirs.home, installRoot: dirs.installRoot, scopeRoot: dirs.scopeRoot };
  });
  afterEach(() => dirs.remove());

  /** Record what would be started, without starting it. */
  function recorder() {
    const calls: Array<{ command: string; args: string[]; options: any }> = [];
    return { calls, spawnChild: (command: string, args: string[], options: any) => {
      calls.push({ command, args, options });
      return { pid: 1, unref() {}, once(event: string, listener: () => void) { if (event === "spawn") listener(); } };
    } };
  }
  const outside = () => ({ inService: false, observed: true });

  test("the copy holds everything the controller imports, and nothing of it is a link", () => {
    const entry = stageProbationController({ home: dirs.home, attempt: ATTEMPT, sourceRoot });
    const root = join(entry, "..", "..");
    expect(basename(root)).toMatch(/^controller-[0-9a-f]{16}$/);
    expect(entry).toBe(join(dirs.home, "update", "attempts", ATTEMPT, basename(root), "update", "boot-probation.mjs"));
    for (const file of CONTROLLER_FILES) {
      const path = join(root, file), text = readFileSync(path, "utf8");
      expect(lstatSync(path).isFile()).toBe(true);
      if (process.platform !== "win32") expect(lstatSync(path).mode & 0o777).toBe(0o600);
      for (const [, specifier] of text.matchAll(/(?:from\s+|import\()["'](\.[^"']+)["']/g)) {
        expect(existsSync(join(path, "..", specifier!)), file + " imports " + specifier).toBe(true);
      }
    }
    expect(stageProbationController({ home: dirs.home, attempt: ATTEMPT, sourceRoot })).toBe(entry);
    writeFileSync(entry, "changed");
    expect(() => stageProbationController({ home: dirs.home, attempt: ATTEMPT, sourceRoot })).toThrow("another file");
    // The version before and the new one can both start a controller for this attempt.
    writeFileSync(join(sourceRoot, "update", "boot-probation.mjs"), "another version");
    expect(readFileSync(stageProbationController({ home: dirs.home, attempt: ATTEMPT, sourceRoot }), "utf8")).toBe("another version");
  });

  test("the copies of earlier attempts are removed by whoever holds the journal, and nothing else", () => {
    const attempts = join(dirs.home, "update", "attempts"), other = (digit: string) => ATTEMPT.slice(0, -1) + digit;
    const first = stageProbationController({ home: dirs.home, attempt: other("8"), sourceRoot });
    const note = { id: ATTEMPT, start: null, order: 1, pid: 1, startId: null, exit: { kind: "stop", at: new Date().toISOString() } } as const;
    keepNote({ home: dirs.home, attempt: other("8"), note });
    // Without the journal nobody knows which of two attempts is the later one.
    stageProbationController({ home: dirs.home, attempt: other("9"), sourceRoot });
    expect(existsSync(first)).toBe(true);
    writeFileSync(join(attempts, other("9"), "kept"), "x");
    const current = stageProbationController({ home: dirs.home, attempt: ATTEMPT, sourceRoot });
    keepNote({ home: dirs.home, attempt: ATTEMPT, note });
    removeOlderCopies(dirs.home, ATTEMPT);
    expect(existsSync(join(attempts, other("8")))).toBe(false);
    expect(readdirSync(join(attempts, other("9")))).toEqual(["kept"]);
    expect(existsSync(current)).toBe(true);
    expect(readNotes(dirs.home, ATTEMPT)).toEqual([note]);
  });

  test.skipIf(process.platform === "win32")("a link in the way of the copy is refused", () => {
    symlinkSync(dirs.installRoot, join(dirs.home, "update"));
    expect(() => stageProbationController({ home: dirs.home, attempt: ATTEMPT, sourceRoot })).toThrow("not a real folder");
    expect(existsSync(join(dirs.installRoot, "attempts"))).toBe(false);
  });

  test("the search for systemd-run may take its time, and a synchronous one starts the controller within the call", async () => {
    const { calls, spawnChild } = recorder();
    const options = { platform: "linux" as const, sourceRoot, spawnChild, placement: () => ({ inService: true, observed: true }) };
    let found = (_path: string | undefined) => {};
    const waiting = launchBootProbation(request, { ...options, findSystemdRun: () => new Promise(done => { found = done; }) });
    await Bun.sleep(5);
    expect(calls).toHaveLength(0);
    found("/usr/bin/systemd-run");
    expect(await waiting).toMatchObject({ launched: true, scoped: true });
    expect(await launchBootProbation(request, { ...options, findSystemdRun: async () => undefined })).toEqual({ launched: false, reason: "cannot_leave_service" });
    // The updater can exit without waiting for the promise.
    const started = launchBootProbation(request, { ...options, findSystemdRun: () => "/usr/bin/systemd-run" });
    expect(calls).toHaveLength(2);
    await started;
  });

  test("it works outside the package, detached, without the lease of its parent", async () => {
    const { calls, spawnChild } = recorder();
    const needed = { Path: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1", OPENCODEX_ADMIN_AUTH_TOKEN: "admin" };
    const env = { ...needed, NODE_OPTIONS: "--require /pkg/x.js", OCX_OWNERSHIP_MUTATION_LEASE_TOKEN: "lease", OPENAI_API_KEY: "key", AWS_SECRET_ACCESS_KEY: "key" };
    expect(await launchBootProbation(request, { env, platform: "linux", sourceRoot, spawnChild, placement: outside })).toEqual({ launched: true, pid: 1, scoped: false });
    const [{ command, args, options }] = calls as [typeof calls[0]];
    expect(command).toBe(process.execPath);
    expect(args[0]!.startsWith(join(dirs.home, "update"))).toBe(true);
    expect(JSON.parse(args[2]!)).toEqual(request);
    expect(options).toMatchObject({ cwd: join(dirs.home, "update"), detached: true, stdio: "ignore" });
    expect(options.env).toEqual(needed);
  });

  test("inside a systemd service it gets its own scope, or is not started at all", async () => {
    const { calls, spawnChild } = recorder();
    const start = (placement: { inService: boolean; observed: boolean }, systemdRun?: string) =>
      launchBootProbation(request, { platform: "linux", sourceRoot, spawnChild, placement: () => placement, findSystemdRun: () => systemdRun });
    expect(await start({ inService: true, observed: true })).toEqual({ launched: false, reason: "cannot_leave_service" });
    expect(await start({ inService: false, observed: false })).toEqual({ launched: false, reason: "service_membership_unknown" });
    expect(calls).toEqual([]);
    expect(await start({ inService: true, observed: true }, "/usr/bin/systemd-run")).toMatchObject({ launched: true, scoped: true });
    expect(calls[0]!.command).toBe("/usr/bin/systemd-run");
    expect(calls[0]!.args.slice(0, 7)).toEqual(["--user", "--scope", "--quiet", "--collect", "--", process.execPath, expect.stringContaining("boot-probation.mjs")]);
  });

  test("a runtime or a home inside the package is refused, and so is a copy that cannot be made", async () => {
    const { calls, spawnChild } = recorder();
    const runtime = join(dirs.installRoot, "bun");
    writeFileSync(runtime, "");
    expect(await launchBootProbation(request, { runtime, platform: "linux", sourceRoot, spawnChild, placement: outside })).toEqual({ launched: false, reason: "runtime_inside_install" });
    const home = join(dirs.installRoot, "home");
    mkdirSync(home);
    expect(await launchBootProbation({ ...request, home }, { platform: "linux", sourceRoot, spawnChild, placement: outside })).toEqual({ launched: false, reason: "home_inside_install" });
    writeFileSync(join(dirs.home, "update"), "in the way");
    expect(await launchBootProbation(request, { platform: "linux", sourceRoot, spawnChild, placement: outside })).toMatchObject({ launched: false, reason: "copy_failed" });
    expect(calls).toEqual([]);
  });

  test("the copy runs on Node alone, takes the journal over and leaves it open when it is stopped", async () => {
    const node = Bun.which("node");
    if (!node) throw new Error("this test needs Node");
    const { home, scopeRoot, installRoot } = dirs;
    const lock = module.acquireActivationLock({ home });
    try {
      const to = observedInstallIdentity(installRoot), from = { root: join(scopeRoot, ".ocx-lkg-1.0.0"), version: "1.0.0", identity: "1:2:3" };
      const first = module.publishActivationJournal({ home, scopeRoot, lock, record: module.createUpdateRecord({ attempt: ATTEMPT, manager: "npm", from, to }) });
      module.transitionActivationJournal({ home, scopeRoot, lock, expectedAttempt: ATTEMPT, expectedRevision: first.revision,
        patch: { phase: "swapped", probation: { homeId: HOME_ID, buildSha: BUILD, previous: UPDATER } } });
    } finally { lock.release(); }
    const entry = stageProbationController({ home, attempt: ATTEMPT, sourceRoot });
    const child = spawn(node, [entry, "--run", JSON.stringify(request)], { cwd: join(home, "update"), stdio: ["ignore", "pipe", "pipe"] });
    let output = "", errors = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { errors += chunk; });
    const exited = new Promise<number | null>(done => child.once("exit", done));
    try {
      const read = () => module.readActivationJournal({ home, scopeRoot }).value;
      const deadline = Date.now() + SPAWN_BUDGET_MS / 2;
      while (read().owner?.pid !== child.pid && child.exitCode === null && Date.now() < deadline) await Bun.sleep(20);
      expect(errors).toBe("");
      expect(read()).toMatchObject({ phase: "probation", owner: { pid: child.pid, epoch: 1 } });
      if (process.platform === "linux") expect(realpathSync("/proc/" + child.pid + "/cwd")).toBe(join(home, "update"));
      if (process.platform !== "win32") {
        child.kill("SIGTERM");
        expect(await exited).toBe(3);
        expect(JSON.parse(output)).toEqual({ outcome: "interrupted" });
        expect(read().phase).toBe("probation");
      }
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  }, SPAWN_BUDGET_MS);
});
