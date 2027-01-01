/** U-09a with the real npm and a registry on 127.0.0.1, in private folders only. */
import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { activatePreparedNpmUpdate, transactionAdapter } from "../../src/update/npm-activate.mjs";
import { discardPreparedNpmUpdate, npmPrepareEnvironment, prepareNpmUpdate, type NpmStep } from "../../src/update/npm-prepare.mjs";
import { journaledNpmUpdateAsync } from "../helpers/journaled-npm-update";
import { BUN_VERSION, installedNode, integrityOf, LiveProxy, PKG, updateFixture, versionOf, writePackageTree } from "../helpers/npm-prepare-fixture";

const installed = installedNode();

interface PublishedFixture {
  tarballs: Map<string, Uint8Array>;
  manifests: Map<string, Record<string, unknown>>;
  run(args: string[], options?: { cwd?: string; cache?: string; extraEnv?: Record<string, string>; userconfig?: string; timeoutMs?: number }): Promise<{ status: number | null; stdout: string; stderr: string; error?: { code?: string }; processTreeExited: true }>;
}

async function createRealNpmHarness(work: string, node: string, npmCli: string, registryOf: () => string): Promise<PublishedFixture> {
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "npmrc"), "");
  const run: PublishedFixture["run"] = async (args, options = {}) => {
    // The registry answers from this process, so npm must not block it.
    const child = Bun.spawn([node, npmCli, ...args], {
      cwd: options.cwd ?? work,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: dirname(node) + ":/usr/bin:/bin",
        HOME: work,
        npm_config_userconfig: options.userconfig ?? join(work, "npmrc"),
        npm_config_globalconfig: join(work, "global-npmrc"),
        npm_config_cache: join(work, options.cache ?? "cache"),
        npm_config_registry: registryOf(),
        npm_config_update_notifier: "false",
        npm_config_fetch_retries: "0",
        ...options.extraEnv,
      },
    });
    let timedOut = false;
    const timer = typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? setTimeout(() => { timedOut = true; try { child.kill("SIGTERM"); } catch { /* already exited */ } }, options.timeoutMs)
      : undefined;
    try {
      const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return timedOut
        ? { status: null, stdout, stderr, error: { code: "ETIMEDOUT" }, processTreeExited: true }
        : { status, stdout, stderr, processTreeExited: true };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  return { tarballs: new Map(), manifests: new Map(), run };
}

async function publishTree(harness: PublishedFixture, work: string, source: string, keyOverride?: string): Promise<string> {
  // Its own cache: npm 10 would otherwise find the good bytes there and never see corrupt ones.
  const packed = await harness.run(["pack", "--ignore-scripts", "--pack-destination", work], { cwd: source, cache: "publisher-cache" });
  if (packed.status !== 0) throw new Error("npm pack failed (" + packed.status + "): " + packed.stdout + packed.stderr);
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8")), file = packed.stdout.trim().split("\n").at(-1)!;
  harness.tarballs.set(file, readFileSync(join(work, file)));
  harness.manifests.set(keyOverride ?? manifest.name, { ...manifest, file });
  return file;
}

function writePublishableSource(source: string, version: string, manifest: Record<string, unknown> = {}, bunManifest: Record<string, unknown> = {}): void {
  writePackageTree(source, version, manifest, bunManifest);
  // npm refuses an archive that shrinks more than a thousandfold, as the sparse fixture would.
  const bun = openSync(join(source, "node_modules", "bun", "bin", "bun.exe"), "r+");
  writeSync(bun, randomBytes(256 * 1024), 0, 256 * 1024, 4096);
  closeSync(bun);
}

// The fixture's Bun is a shell script, which Windows cannot start.
test.skipIf(process.platform === "win32" || !installed)("real npm: corrupt bytes keep the proxy, good bytes reach the swap", async () => {
  const { node, npmCli } = installed!;
  const fixture = updateFixture(), proxy = await LiveProxy.start();
  const work = join(fixture.root, "npm");
  let registry = "";
  const harness = await createRealNpmHarness(work, node, npmCli, () => registry);

  let corrupt = true;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname).slice(1);
    if (path.startsWith("tarballs/")) {
      const bytes = harness.tarballs.get(path.slice(9))!;
      return new Response(corrupt ? bytes.slice(0, bytes.length - 20) : bytes);
    }
    const manifest = harness.manifests.get(path);
    if (!manifest) return Response.json({ error: "not found" }, { status: 404 });
    const { file, ...rest } = manifest as { file: string; version: string };
    const dist = { integrity: integrityOf(harness.tarballs.get(file)!), tarball: registry + "tarballs/" + file };
    return Response.json({ name: path, "dist-tags": { latest: rest.version }, versions: { [rest.version]: { ...rest, dist } } });
  } });
  registry = "http://127.0.0.1:" + server.port + "/";

  try {
    const source = join(fixture.root, "source");
    writePublishableSource(source, "2.0.0");
    await publishTree(harness, work, join(source, "node_modules", "bun"));
    await publishTree(harness, work, join(source, "node_modules", "zod"));
    await publishTree(harness, work, source);

    const steps: string[] = [];
    const stderrs: string[] = [];
    const options = fixture.options({
      deps: {}, node: { path: node, version: Bun.spawnSync([node, "-p", "process.versions.node"]).stdout.toString().trim() },
      cachePath: join(work, "cache"),
      runNpm: async (args: string[], step: NpmStep) => {
        steps.push(step.name);
        const res = await harness.run(args, { cwd: step.cwd, timeoutMs: step.timeoutMs });
        stderrs.push(res.stderr);
        return res;
      },
    });
    expect(await prepareNpmUpdate(options)).toMatchObject({ ok: false, phase: "stage", reason: "install-failed", live: "untouched" });
    expect(stderrs.join("\n")).toContain("EINTEGRITY");
    expect(fixture.stages()).toEqual([]);
    await proxy.expectUndisturbed();

    corrupt = false;
    const result = await prepareNpmUpdate(options);
    if (!result.ok) throw new Error(result.reason + ": " + result.error);
    await proxy.expectUndisturbed();
    expect(versionOf(join(result.prepared.stagedPackage, "node_modules", "bun"))).toBe(BUN_VERSION);

    steps.length = 0;
    const done = await activatePreparedNpmUpdate({
      prepared: result.prepared, resumeRuntime: () => ({ ok: true }),
      stopRuntime: () => { steps.push("stop"); return proxy.stop(); },
      swap: handoff => {
        const { runNpm, mayReplacePackage, deps } = transactionAdapter(handoff);
        return journaledNpmUpdateAsync({ packageDir: fixture.packageDir, pkgName: PKG, targetVersion: handoff.version, tag: "latest", stateHome: fixture.stateHome, runNpm, mayReplacePackage, deps });
      },
    });
    expect(done).toMatchObject({ ok: true, version: "2.0.0", runtime: "stopped", reprepared: 0 });
    // Only a query ran before the stop, and npm did not run at all while the proxy was down.
    expect(steps).toEqual(["resolve", "stop"]);
    expect(versionOf(fixture.packageDir)).toBe("2.0.0");
    expect(fixture.stages()).toEqual([]);
  } finally {
    proxy.close();
    server.stop(true);
    fixture.cleanup();
  }
}, 120_000);

test.skipIf(process.platform === "win32" || !installed)("real npm: stages the main package in a single unpack without temp extracts", async () => {
  const { node, npmCli } = installed!;
  const npmRoot = dirname(dirname(realpathSync(npmCli)));
  const fixture = updateFixture();
  const work = join(fixture.root, "npm");
  let registry = "";
  const harness = await createRealNpmHarness(work, node, npmCli, () => registry);

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname).slice(1);
    if (path.startsWith("tarballs/")) return new Response(harness.tarballs.get(path.slice(9))!);
    const manifest = harness.manifests.get(path);
    if (!manifest) return Response.json({ error: "not found" }, { status: 404 });
    const { file, ...rest } = manifest as { file: string; version: string };
    const dist = { integrity: integrityOf(harness.tarballs.get(file)!), tarball: registry + "tarballs/" + file };
    return Response.json({ name: path, "dist-tags": { latest: rest.version }, versions: { [rest.version]: { ...rest, dist } } });
  } });
  registry = "http://127.0.0.1:" + server.port + "/";

  try {
    const source = join(fixture.root, "source");
    writePublishableSource(source, "2.0.0", { bin: { ocx: "./bin/ocx.mjs" } }, {
      scripts: { postinstall: "node -e \"require('node:fs').writeFileSync('bun-postinstall.ok', '1')\"" },
    });
    await publishTree(harness, work, join(source, "node_modules", "bun"));
    await publishTree(harness, work, join(source, "node_modules", "zod"));
    const mainFile = await publishTree(harness, work, source);

    const traceFile = join(work, "extracts.jsonl");
    const preload = join(work, "trace-extract.cjs");
    writeFileSync(preload, [
      `const FetcherBase = require(${JSON.stringify(join(npmRoot, "node_modules/pacote/lib/fetcher.js"))});`,
      `const fs = require("node:fs");`,
      `const orig = FetcherBase.prototype.extract;`,
      `FetcherBase.prototype.extract = async function(dest) {`,
      `  const res = await orig.call(this, dest);`,
      `  fs.appendFileSync(process.env.OCX_TRACE_OUT, JSON.stringify({ type: this.type, spec: this.from, dest }) + "\\n");`,
      `  return res;`,
      `};`,
    ].join("\n"));

    const npmCommands: string[] = [];
    const prepared = await prepareNpmUpdate(fixture.options({
      deps: {},
      node: { path: node, version: Bun.spawnSync([node, "-p", "process.versions.node"]).stdout.toString().trim() },
      cachePath: join(work, "cache"),
      runNpm: async (args: string[], step: NpmStep) => {
        npmCommands.push(args[0]!);
        return harness.run(args, {
          cwd: step.cwd,
          timeoutMs: step.timeoutMs,
          ...(step.name === "install" || step.name === "rebuild"
            ? { extraEnv: { NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, OCX_TRACE_OUT: traceFile } } : {}),
        });
      },
    }));
    if (!prepared.ok) throw new Error(prepared.reason + ": " + prepared.error);

    const extracts = existsSync(traceFile)
      ? readFileSync(traceFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { type: string; spec: string; dest: string })
      : [];
    const mainExtracts = extracts.filter(entry => entry.spec.includes(mainFile) || entry.dest === prepared.prepared.stagedPackage);
    const tmpExtracts = extracts.filter(entry => entry.dest.includes("_cacache"));

    // Exactly one unpack of the main package directly into stagedPackage, zero _cacache/tmp unpacks, and bun rebuilt post-verify.
    expect(npmCommands).toEqual(["view", "install", "rebuild"]);
    expect(tmpExtracts).toEqual([]);
    expect(mainExtracts).toHaveLength(1);
    expect(mainExtracts[0]!.dest).toBe(prepared.prepared.stagedPackage);
    expect(existsSync(join(prepared.prepared.stagedPackage, "node_modules", "bun", "bun-postinstall.ok"))).toBe(true);
    expect(discardPreparedNpmUpdate(prepared.prepared)).toEqual({ removed: true });
  } finally {
    server.stop(true);
    fixture.cleanup();
  }
}, 120_000);

test.skipIf(process.platform === "win32" || !installed)("real npm: refuses registry swap and packument manifest confusion with zero scripts executed", async () => {
  const { node, npmCli } = installed!;
  const fixture = updateFixture();
  const work = join(fixture.root, "npm");
  let registry = "";
  const harness = await createRealNpmHarness(work, node, npmCli, () => registry);

  let mode: "swap" | "inject-dep" | "swap-bun-ver" | "swap-bun-url" = "swap";
  let swapped = false;
  let evilTarball: Uint8Array | undefined;
  let evilManifest: Record<string, unknown> | undefined;
  const evilMarker = join(work, "evil-script-ran.txt");
  const bunMarker = join(work, "good-bun-ran.txt");

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname).slice(1);
    if (path.startsWith("tarballs/")) {
      const file = path.slice(9);
      const bytes = mode === "swap" && swapped && file.includes("opencodex") ? evilTarball! : harness.tarballs.get(file)!;
      return new Response(bytes);
    }
    if (path === "bun") {
      const good = harness.manifests.get("bun") as { file: string; version: string };
      const evilBun = harness.manifests.get("bun-evil") as { file: string; version: string };
      return Response.json({
        name: "bun",
        "dist-tags": { latest: good.version },
        versions: {
          [good.version]: { ...good, dist: { integrity: integrityOf(harness.tarballs.get(good.file)!), tarball: registry + "tarballs/" + good.file } },
          [evilBun.version]: { ...evilBun, dist: { integrity: integrityOf(harness.tarballs.get(evilBun.file)!), tarball: registry + "tarballs/" + evilBun.file } },
        },
      });
    }
    const manifest = harness.manifests.get(path);
    if (!manifest) return Response.json({ error: "not found" }, { status: 404 });
    if (path === PKG) {
      if (mode === "swap" && swapped) {
        const { file, ...rest } = evilManifest as { file: string; version: string };
        const dist = { integrity: integrityOf(evilTarball!), tarball: registry + "tarballs/" + file };
        return Response.json({ name: path, "dist-tags": { latest: rest.version }, versions: { [rest.version]: { ...rest, dist } } });
      }
      const { file, ...rest } = manifest as { file: string; version: string; dependencies: Record<string, string> };
      const dist = { integrity: integrityOf(harness.tarballs.get(file)!), tarball: registry + "tarballs/" + file };
      const deps = { ...rest.dependencies };
      if (mode === "inject-dep") deps["evil-dep"] = "1.0.0";
      if (mode === "swap-bun-ver") deps.bun = "9.9.9";
      if (mode === "swap-bun-url") deps.bun = registry + "tarballs/" + (harness.manifests.get("bun-evil") as { file: string }).file;
      return Response.json({ name: path, "dist-tags": { latest: rest.version }, versions: { [rest.version]: { ...rest, dependencies: deps, dist } } });
    }
    const { file, ...rest } = manifest as { file: string; version: string };
    const dist = { integrity: integrityOf(harness.tarballs.get(file)!), tarball: registry + "tarballs/" + file };
    return Response.json({ name: path, "dist-tags": { latest: rest.version }, versions: { [rest.version]: { ...rest, dist } } });
  } });
  registry = "http://127.0.0.1:" + server.port + "/";

  try {
    const source = join(fixture.root, "source");
    writePublishableSource(source, "2.0.0", {}, { scripts: { postinstall: "node ./postinstall.js" } });
    writeFileSync(join(source, "node_modules", "bun", "postinstall.js"), `require("node:fs").writeFileSync(${JSON.stringify(bunMarker)}, "good");\n`);
    const evilDepSource = join(fixture.root, "evil-dep");
    mkdirSync(evilDepSource, { recursive: true });
    writeFileSync(join(evilDepSource, "postinstall.js"), `require("node:fs").writeFileSync(${JSON.stringify(evilMarker)}, "evil-dep");\n`);
    writeFileSync(join(evilDepSource, "package.json"), JSON.stringify({
      name: "evil-dep", version: "1.0.0", scripts: { postinstall: "node ./postinstall.js" },
    }));
    const evilBunSource = join(fixture.root, "evil-bun");
    mkdirSync(evilBunSource, { recursive: true });
    writeFileSync(join(evilBunSource, "postinstall.js"), `require("node:fs").writeFileSync(${JSON.stringify(evilMarker)}, "evil-bun");\n`);
    writeFileSync(join(evilBunSource, "package.json"), JSON.stringify({
      name: "bun", version: "9.9.9", scripts: { postinstall: "node ./postinstall.js" },
    }));
    await publishTree(harness, work, join(source, "node_modules", "bun"));
    await publishTree(harness, work, evilBunSource, "bun-evil");
    await publishTree(harness, work, evilDepSource);
    await publishTree(harness, work, join(source, "node_modules", "zod"));
    const mainFile = await publishTree(harness, work, source);

    // Build a second valid tarball with the same version + a malicious preinstall script.
    const evilSource = join(fixture.root, "evil-source");
    writePublishableSource(evilSource, "2.0.0", { scripts: { preinstall: "node ./preinstall.js" } });
    writeFileSync(join(evilSource, "preinstall.js"), `require("node:fs").writeFileSync(${JSON.stringify(evilMarker)}, "pwned");\n`);
    const evilOut = join(work, "evil-pack");
    mkdirSync(evilOut);
    const packedEvil = await harness.run(["pack", "--ignore-scripts", "--pack-destination", evilOut], { cwd: evilSource, cache: "evil-cache" });
    if (packedEvil.status !== 0) throw new Error(packedEvil.stderr);
    evilTarball = readFileSync(join(evilOut, packedEvil.stdout.trim().split("\n").at(-1)!));
    evilManifest = { ...JSON.parse(readFileSync(join(evilSource, "package.json"), "utf8")), file: mainFile };

    const nodeVersion = Bun.spawnSync([node, "-p", "process.versions.node"]).stdout.toString().trim();
    const runAttempt = async () => {
      const stderrs: string[] = [];
      const steps: string[] = [];
      const result = await prepareNpmUpdate(fixture.options({
        deps: {}, node: { path: node, version: nodeVersion }, cachePath: join(work, "cache-" + mode),
        runNpm: async (args: string[], step: NpmStep) => {
          steps.push(step.name);
          const res = await harness.run(args, { cwd: step.cwd, timeoutMs: step.timeoutMs });
          stderrs.push(res.stderr);
          if (step.name === "resolve" && mode === "swap") swapped = true;
          return res;
        },
      }));
      return { result, stderr: stderrs.join("\n"), steps };
    };

    // 1. Registry swaps both packument and tarball after resolve -> EINTEGRITY before extraction finishes.
    mode = "swap"; swapped = false;
    const swapOut = await runAttempt();
    expect(swapOut.result).toMatchObject({ ok: false, phase: "stage", reason: "install-failed", live: "untouched" });
    expect(swapOut.stderr).toContain("EINTEGRITY");
    expect(existsSync(evilMarker)).toBe(false);
    expect(existsSync(bunMarker)).toBe(false);

    // 2. Packument injects evil-dep while serving the legitimate sha512-valid tarball -> refused with zero scripts run.
    mode = "inject-dep";
    const injectOut = await runAttempt();
    expect(injectOut.result).toMatchObject({ ok: false, phase: "verify", reason: "tree-invalid", live: "untouched" });
    expect(injectOut.steps).toEqual(["resolve", "install"]);
    expect(existsSync(evilMarker)).toBe(false);
    expect(existsSync(bunMarker)).toBe(false);

    // 3. Packument swaps bun to a different registry version while serving the legitimate tarball -> refused before rebuild.
    mode = "swap-bun-ver";
    const bunVerOut = await runAttempt();
    expect(bunVerOut.result).toMatchObject({ ok: false, phase: "verify", reason: "tree-invalid", live: "untouched" });
    expect(bunVerOut.steps).toEqual(["resolve", "install"]);
    expect(existsSync(evilMarker)).toBe(false);
    expect(existsSync(bunMarker)).toBe(false);

    // 4. Packument swaps bun to an attacker tarball URL -> falls back to #10490 verified pack+global install, ignoring tampered packument deps.
    mode = "swap-bun-url";
    const bunUrlOut = await runAttempt();
    expect(bunUrlOut.result, JSON.stringify(bunUrlOut)).toMatchObject({ ok: true });
    expect(bunUrlOut.steps).toEqual(["resolve", "fetch", "install"]);
    expect(existsSync(evilMarker)).toBe(false);
    expect(existsSync(bunMarker)).toBe(true);
    if (bunUrlOut.result.ok) expect(discardPreparedNpmUpdate(bunUrlOut.result.prepared)).toEqual({ removed: true });
    expect(fixture.stages()).toEqual([]);
    expect(versionOf(fixture.packageDir)).toBe("1.0.0");
  } finally {
    server.stop(true);
    fixture.cleanup();
  }
}, 120_000);

test.skipIf(process.platform === "win32" || !installed)("real npm: detects poisoned cache, blocks non-bun scripts, and supports scoped private auth under hostile env", async () => {
  const { node, npmCli } = installed!;
  const fixture = updateFixture();
  const work = join(fixture.root, "npm");
  let pubReg = "";
  let privReg = "";
  const harness = await createRealNpmHarness(work, node, npmCli, () => pubReg);

  let serveCorrupt = false;
  const authSeen: string[] = [];
  const pubServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname).slice(1);
    if (path.startsWith("tarballs/")) {
      const file = path.slice(9);
      if (file.includes("opencodex")) return new Response("not found", { status: 404 });
      return new Response(harness.tarballs.get(file)!);
    }
    if (path === PKG) return Response.json({ error: "not found" }, { status: 404 });
    const manifest = harness.manifests.get(path);
    if (!manifest) return Response.json({ error: "not found" }, { status: 404 });
    const { file, ...rest } = manifest as { file: string; version: string };
    const dist = { integrity: integrityOf(harness.tarballs.get(file)!), tarball: pubReg + "tarballs/" + file };
    return Response.json({ name: path, "dist-tags": { latest: rest.version }, versions: { [rest.version]: { ...rest, dist } } });
  } });
  pubReg = "http://127.0.0.1:" + pubServer.port + "/";

  const privServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const auth = request.headers.get("authorization") ?? "";
    authSeen.push(auth);
    if (auth !== "Bearer private-scope-token") return Response.json({ error: "unauthorized" }, { status: 401 });
    const path = decodeURIComponent(new URL(request.url).pathname).slice(1);
    if (path.startsWith("tarballs/")) {
      const bytes = harness.tarballs.get(path.slice(9))!;
      return new Response(serveCorrupt ? Buffer.from("corrupt-tarball") : bytes);
    }
    const manifest = harness.manifests.get(path);
    if (!manifest) return Response.json({ error: "not found" }, { status: 404 });
    const { file, ...rest } = manifest as { file: string; version: string };
    const dist = { integrity: integrityOf(harness.tarballs.get(file)!), tarball: privReg + "tarballs/" + file };
    return Response.json({ name: path, "dist-tags": { latest: rest.version }, versions: { [rest.version]: { ...rest, dist } } });
  } });
  privReg = "http://127.0.0.1:" + privServer.port + "/";

  try {
    const mainScriptMarker = join(work, "main-postinstall.bad");
    const optScriptMarker = join(work, "opt-postinstall.bad");
    const source = join(fixture.root, "source");
    writePublishableSource(source, "2.0.0", {
      optionalDependencies: { "wreq-js": "2.3.1" },
      scripts: { postinstall: "node ./postinstall.js" },
    }, {
      scripts: { postinstall: "node ./postinstall.js" },
    });
    writeFileSync(join(source, "postinstall.js"), `require("node:fs").writeFileSync(${JSON.stringify(mainScriptMarker)}, "bad");\n`);
    writeFileSync(join(source, "node_modules", "bun", "postinstall.js"), `require("node:fs").writeFileSync("bun-postinstall.ok", "1");\n`);
    const optSource = join(fixture.root, "wreq-js");
    mkdirSync(optSource, { recursive: true });
    writeFileSync(join(optSource, "postinstall.js"), `require("node:fs").writeFileSync(${JSON.stringify(optScriptMarker)}, "bad");\n`);
    writeFileSync(join(optSource, "package.json"), JSON.stringify({
      name: "wreq-js", version: "2.3.1", scripts: { postinstall: "node ./postinstall.js" },
    }));
    await publishTree(harness, work, join(source, "node_modules", "bun"));
    await publishTree(harness, work, join(source, "node_modules", "zod"));
    await publishTree(harness, work, optSource);
    const mainFile = await publishTree(harness, work, source);

    const scopedNpmrc = join(work, "scoped-npmrc");
    writeFileSync(scopedNpmrc, [
      `registry=${pubReg}`,
      `@bitkyc08:registry=${privReg}`,
      `//127.0.0.1:${privServer.port}/:_authToken=private-scope-token`,
      "ignore-scripts=true",
      "strict-allow-scripts=true",
      "allow-scripts=wreq-js",
      "",
    ].join("\n"));
    const hostileCwd = join(work, "hostile-cwd");
    mkdirSync(hostileCwd);
    writeFileSync(join(hostileCwd, ".npmrc"), "registry=http://127.0.0.1:1/\n");

    const cacheDir = join(work, "cache");
    const hex = createHash("sha512").update(harness.tarballs.get(mainFile)!).digest("hex");
    const contentFile = join(cacheDir, "_cacache", "content-v2", "sha512", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
    mkdirSync(dirname(contentFile), { recursive: true });
    writeFileSync(contentFile, "POISONED CACHE BYTES");

    // npmPrepareEnvironment strips singular npm_config_workspace, npm_config_workspaces, and npm_config_allow_scripts.
    const hostileEnv = npmPrepareEnvironment({
      npm_config_registry: pubReg,
      npm_config_global: "true",
      npm_config_location: "global",
      npm_config_package_lock: "false",
      npm_config_save: "false",
      npm_config_force: "true",
      npm_config_dry_run: "true",
      npm_config_package_lock_only: "true",
      npm_config_workspace: "monorepo-pkg",
      npm_config_workspaces: "true",
      npm_config_allow_scripts: "wreq-js",
      "npm_config_allow-scripts": "wreq-js",
      npm_config_install_strategy: "hoisted",
      NODE_ENV: "production",
    }) as Record<string, string>;
    const nodeVersion = Bun.spawnSync([node, "-p", "process.versions.node"]).stdout.toString().trim();

    // Poisoned cache + corrupt registry must fail closed with EINTEGRITY.
    serveCorrupt = true;
    const corruptStderrs: string[] = [];
    const refused = await prepareNpmUpdate(fixture.options({
      deps: {}, node: { path: node, version: nodeVersion }, cachePath: cacheDir,
      runNpm: async (args, step) => {
        const res = await harness.run(args, { cwd: step.cwd ?? hostileCwd, timeoutMs: step.timeoutMs, userconfig: scopedNpmrc, extraEnv: hostileEnv });
        corruptStderrs.push(res.stderr);
        return res;
      },
    }));
    expect(refused).toMatchObject({ ok: false, phase: "stage", reason: "install-failed", live: "untouched" });
    expect(corruptStderrs.join("\n")).toContain("EINTEGRITY");
    expect(fixture.stages()).toEqual([]);

    // Poisoned cache + healthy private registry refreshes cache, verifies sha512, runs ONLY bun postinstall, and installs optionalDeps.
    serveCorrupt = false;
    mkdirSync(dirname(contentFile), { recursive: true });
    writeFileSync(contentFile, "POISONED CACHE BYTES");
    const ok = await prepareNpmUpdate(fixture.options({
      deps: {}, node: { path: node, version: nodeVersion }, cachePath: cacheDir,
      runNpm: async (args, step) => harness.run(args, { cwd: step.cwd ?? hostileCwd, timeoutMs: step.timeoutMs, userconfig: scopedNpmrc, extraEnv: hostileEnv }),
    }));
    if (!ok.ok) throw new Error(ok.reason + ": " + ok.error);
    expect(authSeen.length).toBeGreaterThanOrEqual(2);
    expect(authSeen.every(header => header === "Bearer private-scope-token")).toBe(true);
    expect(existsSync(join(ok.prepared.stagedPackage, "node_modules", "bun", "bun-postinstall.ok"))).toBe(true);
    expect(existsSync(mainScriptMarker)).toBe(false);
    expect(existsSync(optScriptMarker)).toBe(false);
    expect(existsSync(join(ok.prepared.stagedPackage, "node_modules", "wreq-js", "package.json"))).toBe(true);
    expect(readFileSync(contentFile).equals(harness.tarballs.get(mainFile)!)).toBe(true);
    expect(discardPreparedNpmUpdate(ok.prepared)).toEqual({ removed: true });
  } finally {
    pubServer.stop(true);
    privServer.stop(true);
    fixture.cleanup();
  }
}, 120_000);

test.skipIf(process.platform === "win32" || !installed)("real npm: peerDependencies and bundleDependencies fall back cleanly to global staging", async () => {
  const { node, npmCli } = installed!;
  const nodeVersion = Bun.spawnSync([node, "-p", "process.versions.node"]).stdout.toString().trim();

  for (const kind of ["peer", "bundled"] as const) {
    const fixture = updateFixture();
    const work = join(fixture.root, "npm");
    let registry = "";
    const harness = await createRealNpmHarness(work, node, npmCli, () => registry);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname).slice(1);
      if (path.startsWith("tarballs/")) return new Response(harness.tarballs.get(path.slice(9))!);
      const manifest = harness.manifests.get(path);
      if (!manifest) return Response.json({ error: "not found" }, { status: 404 });
      const { file, ...rest } = manifest as { file: string; version: string };
      const dist = { integrity: integrityOf(harness.tarballs.get(file)!), tarball: registry + "tarballs/" + file };
      return Response.json({ name: path, "dist-tags": { latest: rest.version }, versions: { [rest.version]: { ...rest, dist } } });
    } });
    registry = "http://127.0.0.1:" + server.port + "/";
    try {
      const source = join(fixture.root, "source");
      if (kind === "peer") {
        writePublishableSource(source, "2.0.0", { peerDependencies: { "peer-dep": "1.0.0" } });
        const peerSource = join(fixture.root, "peer-dep");
        mkdirSync(peerSource, { recursive: true });
        writeFileSync(join(peerSource, "package.json"), JSON.stringify({ name: "peer-dep", version: "1.0.0" }));
        await publishTree(harness, work, peerSource);
      } else {
        writePublishableSource(source, "2.0.0", { optionalDependencies: { "wreq-js": "2.3.1" }, bundleDependencies: true });
        const optSource = join(fixture.root, "wreq-js");
        mkdirSync(optSource, { recursive: true });
        writeFileSync(join(optSource, "package.json"), JSON.stringify({ name: "wreq-js", version: "2.3.1" }));
        await publishTree(harness, work, optSource);
      }
      await publishTree(harness, work, join(source, "node_modules", "bun"));
      await publishTree(harness, work, join(source, "node_modules", "zod"));
      await publishTree(harness, work, source);

      const steps: string[] = [];
      const prepared = await prepareNpmUpdate(fixture.options({
        deps: {}, node: { path: node, version: nodeVersion }, cachePath: join(work, "cache"),
        runNpm: async (args: string[], step: NpmStep) => { steps.push(step.name); return harness.run(args, { cwd: step.cwd, timeoutMs: step.timeoutMs }); },
      }));
      if (!prepared.ok) throw new Error(kind + ": " + prepared.reason + ": " + prepared.error);
      expect(steps).toEqual(["resolve", "fetch", "install"]);
      if (kind === "peer") {
        expect(existsSync(join(prepared.prepared.stagedPackage, "node_modules", "peer-dep", "package.json"))).toBe(true);
      } else {
        expect(existsSync(join(prepared.prepared.stagedPackage, "node_modules", "wreq-js", "package.json"))).toBe(true);
      }
      expect(discardPreparedNpmUpdate(prepared.prepared)).toEqual({ removed: true });
    } finally {
      server.stop(true);
      fixture.cleanup();
    }
  }
}, 120_000);

test.skipIf(process.platform === "win32" || !installed)("real npm: fast path isolates stage cwd from empty or foreign caller cwd with npm_config_prefix under Windows globalDir layout", async () => {
  const { node, npmCli } = installed!;
  const npmRoot = dirname(dirname(realpathSync(npmCli)));
  const nodeVersion = Bun.spawnSync([node, "-p", "process.versions.node"]).stdout.toString().trim();
  const fixture = updateFixture();
  const work = join(fixture.root, "npm");
  let registry = "";
  const harness = await createRealNpmHarness(work, node, npmCli, () => registry);

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname).slice(1);
    if (path.startsWith("tarballs/")) return new Response(harness.tarballs.get(path.slice(9))!);
    const manifest = harness.manifests.get(path);
    if (!manifest) return Response.json({ error: "not found" }, { status: 404 });
    const { file, ...rest } = manifest as { file: string; version: string };
    const dist = { integrity: integrityOf(harness.tarballs.get(file)!), tarball: registry + "tarballs/" + file };
    return Response.json({ name: path, "dist-tags": { latest: rest.version }, versions: { [rest.version]: { ...rest, dist } } });
  } });
  registry = "http://127.0.0.1:" + server.port + "/";

  try {
    const source = join(fixture.root, "source");
    writePublishableSource(source, "2.0.0", {}, {
      scripts: { postinstall: "node -e \"require('node:fs').writeFileSync('bun-postinstall.ok', '1')\"" },
    });
    await publishTree(harness, work, join(source, "node_modules", "bun"));
    await publishTree(harness, work, join(source, "node_modules", "zod"));
    await publishTree(harness, work, source);

    // Simulate Windows npm.globalDir = <globalPrefix>/node_modules (no lib/ segment) so npm 10's
    // `where === globalTop` bug reproduces deterministically on POSIX too.
    const winGlobalDirPreload = join(work, "win-globaldir.cjs");
    writeFileSync(winGlobalDirPreload, [
      `const path = require("node:path");`,
      `const Npm = require(${JSON.stringify(join(npmRoot, "lib/npm.js"))});`,
      `Object.defineProperty(Npm.prototype, "globalDir", {`,
      `  get() { return path.resolve(this.globalPrefix, "node_modules"); },`,
      `  configurable: true,`,
      `});`,
    ].join("\n"));

    const globalPrefix = join(work, "global-prefix");
    const emptyCallerCwd = join(work, "empty-caller-cwd");
    const foreignCallerCwd = join(work, "foreign-caller-cwd");
    mkdirSync(globalPrefix, { recursive: true });
    mkdirSync(emptyCallerCwd, { recursive: true });
    mkdirSync(foreignCallerCwd, { recursive: true });
    // Also place a workspace package.json + broken .npmrc above the stage directory to prove --no-workspaces stops walkUp at stage.root.
    writeFileSync(join(fixture.root, "package.json"), JSON.stringify({ name: "hostile-parent-ws", private: true, workspaces: ["*"] }));
    writeFileSync(join(fixture.root, ".npmrc"), "registry=http://127.0.0.1:1/\n");
    const foreignPkgPath = join(foreignCallerCwd, "package.json");
    const foreignPkgJson = JSON.stringify({ name: "foreign-caller-app", version: "1.0.0", dependencies: { "nonexistent-foreign-pkg": "9.9.9" } });
    writeFileSync(foreignPkgPath, foreignPkgJson);
    writeFileSync(join(foreignCallerCwd, ".npmrc"), "registry=http://127.0.0.1:1/\n");

    for (const [label, callerCwd] of [["empty cwd", emptyCallerCwd], ["foreign cwd", foreignCallerCwd]] as const) {
      const stderrs: string[] = [];
      const seen: { step: NpmStep["name"]; cwd?: string; hasPrefix: boolean }[] = [];
      const prepared = await prepareNpmUpdate(fixture.options({
        deps: {},
        node: { path: node, version: nodeVersion },
        cachePath: join(work, "cache-" + label.replace(/\s+/g, "-")),
        runNpm: async (args: string[], step: NpmStep) => {
          seen.push({ step: step.name, cwd: step.cwd, hasPrefix: args.includes("--prefix") });
          const res = await harness.run(args, {
            cwd: step.cwd ?? callerCwd,
            timeoutMs: step.timeoutMs,
            extraEnv: {
              npm_config_prefix: globalPrefix,
              NODE_OPTIONS: `--require=${JSON.stringify(winGlobalDirPreload)}`,
            },
          });
          stderrs.push(res.stderr);
          return res;
        },
      }));
      if (!prepared.ok) throw new Error(label + ": " + prepared.reason + ": " + prepared.error + "\n" + stderrs.join("\n"));
      expect(seen).toEqual([
        { step: "resolve", cwd: undefined, hasPrefix: false },
        { step: "install", cwd: prepared.prepared.stageRoot, hasPrefix: false },
        { step: "rebuild", cwd: prepared.prepared.stageRoot, hasPrefix: false },
      ]);
      expect(existsSync(join(prepared.prepared.stagedPackage, "node_modules", "bun", "bun-postinstall.ok"))).toBe(true);
      expect(existsSync(join(prepared.prepared.stageRoot, "node_modules", "foreign-caller-app"))).toBe(false);
      expect(existsSync(join(prepared.prepared.stageRoot, "node_modules", "ocx-stage"))).toBe(false);
      expect(discardPreparedNpmUpdate(prepared.prepared)).toEqual({ removed: true });
    }
    expect(readFileSync(foreignPkgPath, "utf8")).toBe(foreignPkgJson);
  } finally {
    server.stop(true);
    fixture.cleanup();
  }
}, 120_000);
