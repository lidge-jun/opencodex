/** U-09a with the real npm and a registry on 127.0.0.1, in private folders only. */
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { activatePreparedNpmUpdate, transactionAdapter } from "../../src/update/npm-activate.mjs";
import { prepareNpmUpdate, type NpmStep } from "../../src/update/npm-prepare.mjs";
import { journaledNpmUpdateAsync } from "../helpers/journaled-npm-update";
import { BUN_VERSION, installedNode, integrityOf, LiveProxy, PKG, updateFixture, versionOf, writePackageTree } from "../helpers/npm-prepare-fixture";

const installed = installedNode();

// The fixture's Bun is a shell script, which Windows cannot start.
test.skipIf(process.platform === "win32" || !installed)("real npm: corrupt bytes keep the proxy, good bytes reach the swap", async () => {
  const { node, npmCli } = installed!;
  const fixture = updateFixture(), proxy = await LiveProxy.start();
  const work = join(fixture.root, "npm");
  mkdirSync(work);
  writeFileSync(join(work, "npmrc"), "");
  let registry = "";
  const run = async (args: string[], cwd = work, cache = "cache") => {
    // The registry answers from this process, so npm must not block it.
    const child = Bun.spawn([node, npmCli, ...args], { cwd, stdout: "pipe", stderr: "pipe", env: {
      PATH: dirname(node) + ":/usr/bin:/bin", HOME: work, npm_config_userconfig: join(work, "npmrc"), npm_config_globalconfig: join(work, "global-npmrc"),
      npm_config_cache: join(work, cache), npm_config_registry: registry, npm_config_update_notifier: "false", npm_config_fetch_retries: "0",
    } });
    const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { status, stdout, stderr, processTreeExited: true };
  };

  const tarballs = new Map<string, Uint8Array>(), manifests = new Map<string, Record<string, unknown>>();
  const publish = async (source: string) => {
    // Its own cache: npm 10 would otherwise find the good bytes there and never see the corrupt ones.
    const packed = await run(["pack", "--ignore-scripts", "--pack-destination", work], source, "publisher-cache");
    if (packed.status !== 0) throw new Error("npm pack failed (" + packed.status + "): " + packed.stdout + packed.stderr);
    const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8")), file = packed.stdout.trim().split("\n").at(-1)!;
    tarballs.set(file, readFileSync(join(work, file)));
    manifests.set(manifest.name, { ...manifest, file });
  };
  let corrupt = true;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname).slice(1);
    if (path.startsWith("tarballs/")) {
      const bytes = tarballs.get(path.slice(9))!;
      return new Response(corrupt ? bytes.slice(0, bytes.length - 20) : bytes);
    }
    const manifest = manifests.get(path);
    if (!manifest) return Response.json({ error: "not found" }, { status: 404 });
    const { file, ...rest } = manifest as { file: string; version: string };
    const dist = { integrity: integrityOf(tarballs.get(file)!), tarball: registry + "tarballs/" + file };
    return Response.json({ name: path, "dist-tags": { latest: rest.version }, versions: { [rest.version]: { ...rest, dist } } });
  } });
  registry = "http://127.0.0.1:" + server.port + "/";

  try {
    const source = join(fixture.root, "source");
    writePackageTree(source, "2.0.0");
    // npm refuses an archive that shrinks more than a thousandfold, as the sparse fixture would.
    const bun = openSync(join(source, "node_modules", "bun", "bin", "bun.exe"), "r+");
    writeSync(bun, randomBytes(256 * 1024), 0, 256 * 1024, 4096);
    closeSync(bun);
    await publish(join(source, "node_modules", "bun"));
    await publish(join(source, "node_modules", "zod"));
    await publish(source);

    const steps: string[] = [];
    const options = fixture.options({
      deps: {}, node: { path: node, version: Bun.spawnSync([node, "-p", "process.versions.node"]).stdout.toString().trim() },
      cachePath: join(work, "cache"),
      runNpm: async (args: string[], step: NpmStep) => { steps.push(step.name); return run(args); },
    });
    expect(await prepareNpmUpdate(options)).toMatchObject({ ok: false, phase: "stage", reason: "download-failed" });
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
