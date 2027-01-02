/**
 * The npm package ships ocx-child and the remote-workspace helper as Rust source. They have to build from
 * the packed files alone.
 *
 * ocx-child depends on ../ocx-acp, which the package once left out, and through it on a crate of ../goat2. The manifest also declares its
 * link_websocket test target, and Cargo refuses to build a package whose declared target has no file.
 * cargo metadata accepts that case and cargo fetch does not, so both run here. Neither compiles anything,
 * so neither notices a file that the source includes at compile time. The packaged rust sources job of
 * rust-crates.yml sets OCX_PACKAGED_RUST_CHECK=1 to compile the packed copy as well.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const PACKAGED = ["native/ocx-child/Cargo.toml", "native/remote-workspace-helper/Cargo.toml"];
/** What may ship. The files list in package.json is the only protection: npm packs target/ despite .npmignore. */
const SHIPPED = /^native\/(?:Cargo\.(?:toml|lock)|(?:ocx-acp|ocx-child|ocx-core-wasm|ocx-host|ocx-platform|ocx-protocol|ocx-store|ocx-wire|remote-workspace-helper)\/(?:Cargo\.toml|README\.md|build\.rs|src\/.+\.(?:rs|json))|ocx-store\/migrations\/ocx\/.+\.(?:sql|json)|ocx-child\/(?:SHA256SUMS|tests\/link_websocket\.rs)|goat2\/(?:Cargo\.toml|LICENSE|NOTICE|PROVENANCE\.md|LICENSES\/[^/]+\.txt|crates\/[^/]+\/(?:Cargo\.toml|src\/.+\.rs)|packages\/[^/]+\/[^/]+\.json)|native-set\.json|ocx_core\.wasm|bin\/ocx-acp)$/;
const CARGO_MS = 60_000;
const cargo = rustToolchainEnv("cargo");
const npm = Bun.which("npm");
/** A CI runner has both tools, so there a missing one is a failure. The file list is the same on every platform. */
const skipped = process.platform === "win32" || (!process.env.CI && (cargo.bin === null || npm === null));

describe.skipIf(skipped)("the Rust sources in the npm package", () => {
  let directory: string;
  let files: string[];

  const run = (args: string[], cwd = directory, timeout = CARGO_MS) => {
    const result = Bun.spawnSync([cargo.bin ?? "cargo", ...args], { cwd, env: cargo.env, stdout: "pipe", stderr: "pipe", timeout });
    return { ok: result.success, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };

  beforeAll(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), "ocx-packed-rust-")));
    const packed = Bun.spawnSync([npm ?? "npm", "pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: repoPath(), stdout: "pipe", stderr: "pipe", timeout: CARGO_MS,
    });
    expect(packed.exitCode, packed.stderr.toString()).toBe(0);
    // npm 11 prints a list and some releases an object keyed by package name.
    const report = Object.values(JSON.parse(packed.stdout.toString()) as Record<string, { files: { path: string }[] }>)[0]!;
    files = report.files.map(file => file.path).filter(path => path.startsWith("native/"));
    for (const path of files) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      cpSync(repoPath(...path.split("/")), join(directory, path));
    }
    // The packed copy is resolved offline, so the registry crates of the lockfiles have to be here first.
    for (const manifest of PACKAGED) {
      const fetched = run(["fetch", "--locked", "--manifest-path", repoPath(...manifest.split("/"))], repoPath());
      expect(fetched.ok, fetched.stderr + cargo.describe()).toBe(true);
    }
  }, 180_000);
  afterAll(() => { if (directory) removeTreeWithRetry(directory); });

  test("only manifests and sources are packed", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter(path => !SHIPPED.test(path))).toEqual([]);
    for (const path of ["native/target/debug/ocx-acp-probe", "native/ocx-acp/target/debug/ocx-acp-probe", "native/goat2/target/debug/x.rs", "native/goat2/family.lock"]) expect(SHIPPED.test(path), path).toBe(false);
    // The upstream sources go out with their license and notices.
    for (const name of ["LICENSE", "NOTICE", "PROVENANCE.md"]) expect(files).toContain("native/goat2/" + name);
    // Cargo builds a crate without its build script in silence when the file is missing.
    for (const crate of new Set(files.map(path => path.split("/")[1]!))) {
      if (existsSync(repoPath("native", crate, "build.rs"))) expect(files).toContain("native/" + crate + "/build.rs");
    }
  });

  for (const manifest of PACKAGED) {
    test(manifest + " resolves offline from the packed files", () => {
      const at = join(directory, ...manifest.split("/"));
      const fetched = run(["fetch", "--offline", "--locked", "--manifest-path", at]);
      expect(fetched.ok, fetched.stderr).toBe(true);
      const metadata = run(["metadata", "--offline", "--locked", "--format-version", "1", "--manifest-path", at]);
      expect(metadata.ok, metadata.stderr).toBe(true);
      const local = (JSON.parse(metadata.stdout) as { packages: { name: string; source: string | null; manifest_path: string; targets: { src_path: string }[] }[] })
        .packages.filter(entry => entry.source === null);
      expect(local.map(entry => entry.manifest_path)).toContain(at);
      for (const entry of local) {
        // A path outside the copy would mean that the checkout filled a gap in the package.
        for (const path of [entry.manifest_path, ...entry.targets.map(target => target.src_path)]) {
          expect(path.startsWith(directory), path).toBe(true);
          expect(existsSync(path), path).toBe(true);
        }
      }
      if (manifest.includes("ocx-child")) expect(local.map(entry => entry.name).sort()).toEqual([
        "goat2-secret-redaction", "goat2-usage", "ocx-acp", "ocx-core-wasm", "ocx-host", "ocx-platform", "ocx-protocol", "ocx-store", "ocx-wire", "opencodex-child", "opencodex-remote-workspace-helper",
      ]);
    }, 2 * CARGO_MS);

    test.skipIf(process.env.OCX_PACKAGED_RUST_CHECK !== "1")(manifest + " compiles from the packed files", () => {
      const checked = run(["check", "--offline", "--locked", "--manifest-path", join(directory, ...manifest.split("/"))], directory, 4 * CARGO_MS);
      expect(checked.ok, checked.stderr).toBe(true);
    }, 5 * CARGO_MS);
  }

  test("a missing dependency or declared target is noticed", () => {
    const at = join(directory, "native", "ocx-child", "Cargo.toml");
    for (const [path, reason] of [["native/ocx-child/tests/link_websocket.rs", "link_websocket"], ["native/ocx-acp/Cargo.toml", "ocx-acp"]] as const) {
      expect(files).toContain(path);
      rmSync(join(directory, path));
      const fetched = run(["fetch", "--offline", "--locked", "--manifest-path", at]);
      cpSync(repoPath(...path.split("/")), join(directory, path));
      expect(fetched.ok, path).toBe(false);
      expect(fetched.stderr).toContain(reason);
    }
  }, 2 * CARGO_MS);
});
