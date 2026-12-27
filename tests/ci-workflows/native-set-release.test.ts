/** The native set manifest from the generator to the npm tarball that release.yml checks before publishing. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  NATIVE_SET_SPECS, buildNativeSetManifest, manifestDigest, verifyPackedNativeSet, writeNativeSetManifest,
} from "../../scripts/generate-native-set";
import { withoutGitRepositoryEnv } from "../../scripts/git-repository-env";
import { NATIVE_SET_MANIFEST_PATH, parseNativeSetManifest, verifyNativeSet } from "../../src/lib/native-set";
import { OCX_CORE_ABI_VERSION, loadOcxCoreBridge } from "../../src/lib/ocx-wasm-bridge";
import { CORE_PATH, FIXTURE_BUILD, FIXTURE_TARGET, fixtureRoot, manifestFor, putFile } from "../helpers/native-set-fixture";
import { repoPath } from "../helpers/repo-root";
import { buildWasiTestModule } from "../helpers/wasi-test-module";

interface Step { id?: string; name?: string; uses?: string; run?: string; if?: string; env?: Record<string, string>; with?: Record<string, string>; "continue-on-error"?: unknown }
interface Job { needs?: string | string[]; env?: Record<string, string>; outputs?: Record<string, string>; steps: Step[] }
interface Workflow { env?: Record<string, string>; jobs: Record<string, Job> }
const workflow = (name: string): Workflow => Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", name), "utf8")) as Workflow;
const packageJson = JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as { files: string[]; scripts: Record<string, string> };

const CORE = buildWasiTestModule({ responseJson: JSON.stringify({ ok: true, abiVersion: OCX_CORE_ABI_VERSION, data: {} }) });
const PROGRAM = new TextEncoder().encode("a program for one target");
const GENERATOR = repoPath("scripts", "generate-native-set.ts");
const posix = process.platform !== "win32";

function builtRoot(files: Record<string, Uint8Array> = { [CORE_PATH]: CORE }): string {
  const root = fixtureRoot();
  for (const [path, bytes] of Object.entries(files)) putFile(root, path, bytes);
  writeNativeSetManifest(root, buildNativeSetManifest(root, FIXTURE_BUILD, FIXTURE_TARGET));
  return root;
}

function run(command: string[], cwd: string, env: Record<string, string | undefined> = {}) {
  const result = Bun.spawnSync(command, { cwd, env: { ...withoutGitRepositoryEnv(process.env), ...env }, stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

describe("the native set generator", () => {
  test("what it records is what the runtime accepts", () => {
    const root = builtRoot({ [CORE_PATH]: CORE, "native/bin/ocx-acp": PROGRAM });
    const manifest = parseNativeSetManifest(readFileSync(join(root, NATIVE_SET_MANIFEST_PATH), "utf8"))!;
    expect(manifest).toMatchObject({ schemaVersion: 1, ...FIXTURE_BUILD });
    expect(manifest.artifacts).toMatchObject([
      { id: "core-wasm", path: CORE_PATH, size: CORE.byteLength, abi: OCX_CORE_ABI_VERSION, need: "required" },
      { id: "ocx-acp", path: "native/bin/ocx-acp", size: PROGRAM.byteLength, target: FIXTURE_TARGET, need: "optional" },
    ]);
    expect(manifest.artifacts[0]).not.toHaveProperty("target");
    const source = { root, build: FIXTURE_BUILD, target: FIXTURE_TARGET };
    expect(verifyNativeSet(source, "strict")).toEqual({ ok: true, packaged: true, verified: ["core-wasm", "ocx-acp"], failures: [] });
    expect(loadOcxCoreBridge({ nativeSet: source, requireWasm: true }).backend).toBe("wasm-wasi");
    expect(verifyPackedNativeSet(root, FIXTURE_BUILD)).toEqual(manifest);
  });

  test("a missing required artifact fails and a missing optional one is left out", () => {
    expect(buildNativeSetManifest(builtRoot(), FIXTURE_BUILD, FIXTURE_TARGET).artifacts.map(artifact => artifact.id)).toEqual(["core-wasm"]);
    expect(() => buildNativeSetManifest(fixtureRoot(), FIXTURE_BUILD, FIXTURE_TARGET)).toThrow("required native artifact core-wasm is missing");
  });

  test("a packed tree must list and match everything it ships", () => {
    const files = { [CORE_PATH]: CORE, "native/bin/ocx-acp": PROGRAM };
    const cases: Array<[string, (root: string) => void, string]> = [
      ["changed module", root => putFile(root, CORE_PATH, new Uint8Array([...CORE.slice(0, -1), CORE.at(-1)! ^ 1])), "sha256_mismatch"],
      ["changed optional program", root => putFile(root, "native/bin/ocx-acp", "x"), "size_mismatch"],
      ["unlisted module", root => putFile(root, "native/second.wasm", CORE), "does not list native/second.wasm"],
      ["unlisted program", root => putFile(root, "native/bin/other", "x"), "does not list native/bin/other"],
      ["no core module entry", root => {
        const { artifacts } = buildNativeSetManifest(root, FIXTURE_BUILD, FIXTURE_TARGET);
        writeNativeSetManifest(root, manifestFor(artifacts.filter(artifact => artifact.id !== "core-wasm")));
      }, "does not list core-wasm"],
      ["core module marked optional", root => {
        const { artifacts } = buildNativeSetManifest(root, FIXTURE_BUILD, FIXTURE_TARGET);
        writeNativeSetManifest(root, manifestFor(artifacts.map(artifact => ({ ...artifact, need: "optional" as const }))));
      }, "describes core-wasm differently"],
    ];
    for (const [name, change, message] of cases) {
      const root = builtRoot(files);
      change(root);
      expect(() => verifyPackedNativeSet(root, FIXTURE_BUILD), name).toThrow(message);
    }
    expect(() => verifyPackedNativeSet(builtRoot(), { ...FIXTURE_BUILD, commit: "b".repeat(40) })).toThrow("commit_mismatch");
    expect(() => verifyPackedNativeSet(builtRoot(), { ...FIXTURE_BUILD, version: "9.8.8" })).toThrow("version_mismatch");
  });

  test("a module and manifest replaced together no longer match the generated digest", () => {
    const root = builtRoot();
    const generated = manifestDigest(root);
    expect(verifyPackedNativeSet(root, FIXTURE_BUILD, generated).artifacts).toHaveLength(1);
    putFile(root, CORE_PATH, new Uint8Array([...CORE.slice(0, -1), CORE.at(-1)! ^ 1]));
    writeNativeSetManifest(root, buildNativeSetManifest(root, FIXTURE_BUILD, FIXTURE_TARGET));
    expect(() => verifyPackedNativeSet(root, FIXTURE_BUILD)).not.toThrow();
    expect(() => verifyPackedNativeSet(root, FIXTURE_BUILD, generated)).toThrow("is not the one that was generated");
  });

  test.skipIf(!posix)("a packed tree with a link is refused", () => {
    for (const path of [CORE_PATH, NATIVE_SET_MANIFEST_PATH, "native"]) {
      const root = builtRoot();
      const outside = join(fixtureRoot(), "moved");
      renameSync(join(root, path), outside);
      symlinkSync(outside, join(root, path));
      expect(() => verifyPackedNativeSet(root, FIXTURE_BUILD), path).toThrow("is a link");
    }
  });

  test("the command binds the checkout's commit, loads the module and leaves no manifest after a failure", () => {
    const root = fixtureRoot();
    putFile(root, "package.json", JSON.stringify({ name: "fixture", version: "9.8.7" }));
    putFile(root, "built.wasm", CORE);
    putFile(root, "broken.wasm", new Uint8Array([0, 0x61, 0x73, 0x6d]));
    putFile(root, "native/.keep", "");
    const git = (...args: string[]) => run(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", ...args], root);
    expect(git("init", "-q").exitCode).toBe(0);
    expect(git("add", ".").exitCode).toBe(0);
    expect(git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "source").exitCode).toBe(0);
    const commit = git("rev-parse", "HEAD").output.trim();
    const manifest = join(root, NATIVE_SET_MANIFEST_PATH);
    const output = join(root, "github-output");
    const generate = (...args: string[]) => run([process.execPath, GENERATOR, "generate", "--root", root, ...args], root, { GITHUB_OUTPUT: output });

    const written = generate("--commit", commit, "--core-wasm", join(root, "built.wasm"));
    expect(written.exitCode, written.output).toBe(0);
    expect(written.output).toContain("loads (wasm-wasi)");
    expect(parseNativeSetManifest(readFileSync(manifest, "utf8"))).toMatchObject({ version: "9.8.7", commit });
    expect(readFileSync(output, "utf8")).toBe(`manifest_sha256=${manifestDigest(root)}\n`);
    const verify = (sha: string) => run([process.execPath, GENERATOR, "verify", "--root", root, "--version", "9.8.7", "--commit", sha], root);
    expect(verify(commit).exitCode).toBe(0);
    expect(verify("b".repeat(40)).exitCode).not.toBe(0);

    expect(generate("--commit", "b".repeat(40)).output).toContain("the checkout is at");
    const broken = generate("--commit", commit, "--core-wasm", join(root, "broken.wasm"));
    expect(broken.exitCode).not.toBe(0);
    expect(broken.output).toContain("wasm_compile_failed");
    expect(existsSync(manifest)).toBe(false);
  }, 30_000);
});

describe("the native set in a release", () => {
  const release = workflow("release.yml");
  const steps = (job: string): Step[] => release.jobs[job]!.steps;
  const indexOf = (job: string, name: string): number => {
    const index = steps(job).findIndex(step => step.name === name);
    expect(index, `${job}: ${name}`).toBeGreaterThanOrEqual(0);
    return index;
  };
  const VERIFY = "Verify the packed native set";

  test("package-npm builds the module and its manifest from the selected source before packing", () => {
    const build = indexOf("package-npm", "Build the native set");
    expect(indexOf("package-npm", "Stamp and verify release version")).toBeLessThan(build);
    expect(build).toBeLessThan(indexOf("package-npm", "Build npm package"));
    expect(steps("package-npm")[build]).toEqual({ name: "Build the native set", id: "native-set", uses: "./trusted-release-policy/.github/actions/build-native-set" });
    const action = Bun.YAML.parse(readFileSync(repoPath(".github", "actions", "build-native-set", "action.yml"), "utf8")) as {
      outputs: Record<string, { value: string }>; runs: { steps: Step[] };
    };
    const [rust, compile, ...rest] = action.runs.steps;
    expect(rest).toEqual([]);
    // The digest leaves the job before candidate lifecycle scripts run, and verify-release compares it.
    expect(compile!.id).toBe("generate");
    expect(action.outputs.manifest_sha256!.value).toBe("${{ steps.generate.outputs.manifest_sha256 }}");
    expect(release.jobs["package-npm"]!.outputs!.native_set_sha256).toBe("${{ steps.native-set.outputs.manifest_sha256 }}");
    expect(release.jobs["verify-release"]!.env!.NATIVE_SET_SHA256).toBe("${{ needs.package-npm.outputs.native_set_sha256 }}");
    const script = compile!.run!;
    expect(script).toContain("cargo build --release --locked --manifest-path native/ocx-core-wasm/Cargo.toml --target wasm32-wasip1");
    expect(script).toContain('trusted-release-policy/scripts/generate-native-set.ts generate --root . --commit "$SOURCE_SHA"');
    // The pull request check has to build the module with the compiler that a release uses.
    const { RUST_VERSION } = workflow("rust-crates.yml").env!;
    expect(rust!.with).toEqual({ toolchain: RUST_VERSION, targets: "wasm32-wasip1" });
    expect(compile!.env).toEqual({ RUSTUP_TOOLCHAIN: RUST_VERSION });
  });

  test("publication waits for the check of the packed set", () => {
    expect(indexOf("verify-release", "Download npm package by immutable artifact ID")).toBeLessThan(indexOf("verify-release", VERIFY));
    expect(indexOf("verify-release", VERIFY)).toBeLessThan(indexOf("verify-release", "Upload verification receipt"));
    expect(release.jobs.publish!.needs).toContain("verify-release");
    const step = steps("verify-release")[indexOf("verify-release", VERIFY)]!;
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
  });

  test("the npm package lists the manifest and every artifact", () => {
    for (const path of [NATIVE_SET_MANIFEST_PATH, ...NATIVE_SET_SPECS.map(spec => spec.path)]) expect(packageJson.files).toContain(path);
    expect(packageJson.scripts["generate:native-set"]).toBe("bun scripts/generate-native-set.ts generate");
    expect(packageJson.scripts["build:core-wasm"]).toContain("bun run generate:native-set --core-wasm");
  });

  const npm = Bun.which("npm");
  /** A CI runner has npm, so there a missing one is a failure. */
  test.skipIf(!posix || (!process.env.CI && npm === null))("npm packs the git-ignored set, and the workflow step accepts only an intact tarball", () => {
    const step = steps("verify-release")[indexOf("verify-release", VERIFY)]!.run!;
    const check = (root: string, generated = manifestDigest(root)) => {
      // The step runs in the workflow's own checkout, beside the downloaded tarball.
      const checkout = fixtureRoot();
      for (const name of ["scripts", "src", "package.json"]) symlinkSync(repoPath(name), join(checkout, name));
      mkdirSync(join(checkout, "npm-artifact"));
      const packed = run([npm ?? "npm", "pack", "--ignore-scripts", "--json", "--pack-destination", join(checkout, "npm-artifact")], root);
      expect(packed.exitCode, packed.output).toBe(0);
      const [name] = [...new Bun.Glob("*.tgz").scanSync(join(checkout, "npm-artifact"))];
      expect(run(["mv", name!, "package.tgz"], join(checkout, "npm-artifact")).exitCode).toBe(0);
      return run(["bash", "-e", "-c", step], checkout, {
        PATH: `${dirname(process.execPath)}:${process.env.PATH}`, RUNNER_TEMP: fixtureRoot(),
        RELEASE_VERSION: FIXTURE_BUILD.version, SOURCE_SHA: FIXTURE_BUILD.commit, NATIVE_SET_SHA256: generated,
      });
    };
    const packable = (): string => {
      const root = builtRoot();
      putFile(root, "package.json", JSON.stringify({ name: "fixture", version: FIXTURE_BUILD.version, files: packageJson.files }));
      putFile(root, ".gitignore", readFileSync(repoPath(".gitignore"), "utf8"));
      return root;
    };
    const intact = check(packable());
    expect(intact.exitCode, intact.output).toBe(0);
    expect(intact.output).toContain("Verified 1 native artifact(s)");

    const changed = packable();
    putFile(changed, CORE_PATH, new Uint8Array([...CORE, 0]));
    const refused = check(changed);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.output).toContain("size_mismatch");

    const other = packable();
    writeNativeSetManifest(other, buildNativeSetManifest(other, { ...FIXTURE_BUILD, commit: "b".repeat(40) }, FIXTURE_TARGET));
    expect(check(other).output).toContain("commit_mismatch");

    const replaced = packable();
    const generated = manifestDigest(replaced);
    putFile(replaced, CORE_PATH, new Uint8Array([...CORE, 0]));
    writeNativeSetManifest(replaced, buildNativeSetManifest(replaced, FIXTURE_BUILD, FIXTURE_TARGET));
    expect(check(replaced, generated).output).toContain("is not the one that was generated");
    expect(check(packable(), "").output).toContain("NATIVE_SET_SHA256 is required");
  }, 60_000);
});
