import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkRustLayers } from "../../scripts/check-rust-layers";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

function writeFile(root: string, rel: string, content: string): void {
  const target = join(root, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function seedValidWorkspace(root: string): void {
  writeFile(
    root,
    "Cargo.toml",
    `[workspace]
resolver = "2"
members = [
  "ocx-protocol",
  "ocx-core-wasm",
  "ocx-acp",
  "ocx-child",
  "ocx-host",
  "remote-workspace-helper",
]
exclude = ["goat2"]

[workspace.lints.rust]
unsafe_code = "forbid"
unsafe_op_in_unsafe_fn = "deny"

[workspace.lints.clippy]
disallowed_methods = "deny"
`,
  );

  writeFile(
    root,
    "deny.toml",
    readFileSync(repoPath("native", "deny.toml"), "utf8"),
  );

  writeFile(
    root,
    "ocx-protocol/Cargo.toml",
    `[package]
name = "ocx-protocol"
version = "0.0.0"
edition = "2024"

[package.metadata.ocx]
layer = 0

[lints]
workspace = true
`,
  );
  writeFile(root, "ocx-protocol/src/lib.rs", "#![forbid(unsafe_code)]\n");

  writeFile(
    root,
    "ocx-core-wasm/Cargo.toml",
    `[package]
name = "ocx-core-wasm"
version = "0.1.0"
edition = "2024"

[package.metadata.ocx]
layer = 1

[lints]
workspace = true

[dependencies]
ocx-protocol = { path = "../ocx-protocol" }
serde = "1"
`,
  );
  writeFile(root, "ocx-core-wasm/src/lib.rs", "#![forbid(unsafe_code)]\n");

  writeFile(
    root,
    "ocx-acp/Cargo.toml",
    `[package]
name = "ocx-acp"
version = "0.0.0"
edition = "2024"

[package.metadata.ocx]
layer = 2

[lints]
workspace = true

[dependencies]
reqwest = { version = "=0.12.24", default-features = false, features = ["rustls-tls-webpki-roots"] }
`,
  );
  writeFile(root, "ocx-acp/src/lib.rs", "#![forbid(unsafe_code)]\n");

  writeFile(
    root,
    "ocx-child/Cargo.toml",
    `[package]
name = "opencodex-child"
version = "0.1.0"
edition = "2024"

[package.metadata.ocx]
layer = 4

[dependencies]
ocx-acp = { path = "../ocx-acp" }

[lints.rust]
unsafe_op_in_unsafe_fn = "deny"

[lints.clippy]
disallowed_methods = "deny"
`,
  );
  writeFile(root, "ocx-child/src/lib.rs", "#![deny(unsafe_op_in_unsafe_fn)]\n");

  writeFile(
    root,
    "ocx-host/Cargo.toml",
    `[package]
name = "ocx-host"
version = "0.1.0"
edition = "2024"

[package.metadata.ocx]
layer = 4

[lints]
workspace = true

[dependencies]
ocx-protocol = { path = "../ocx-protocol" }
tokio-rustls = { version = "0.26", default-features = false, features = ["ring", "tls12"] }
`,
  );
  writeFile(root, "ocx-host/src/lib.rs", "#![forbid(unsafe_code)]\n");

  writeFile(
    root,
    "remote-workspace-helper/Cargo.toml",
    `[package]
name = "opencodex-remote-workspace-helper"
version = "0.1.0"
edition = "2024"

[package.metadata.ocx]
layer = 4

[lints]
workspace = true
`,
  );
  writeFile(root, "remote-workspace-helper/src/main.rs", "fn main() {}\n");

  writeFile(
    root,
    "Cargo.lock",
    `version = 4

[[package]]
name = "ocx-protocol"
version = "0.0.0"

[[package]]
name = "ocx-core-wasm"
version = "0.1.0"
dependencies = ["ocx-protocol", "serde"]

[[package]]
name = "serde"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "ring"
version = "0.17.14"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "rustls"
version = "0.23.49"
source = "registry+https://github.com/rust-lang/crates.io-index"
dependencies = ["ring"]

[[package]]
name = "tokio-rustls"
version = "0.26.6"
source = "registry+https://github.com/rust-lang/crates.io-index"
dependencies = ["rustls"]
`,
  );
}

function runCli(nativeDir: string): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(
    [process.execPath, repoPath("scripts", "check-rust-layers.ts"), "--native-dir", nativeDir],
    { stdout: "pipe", stderr: "pipe" },
  );
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("Rust workspace layer, purity, TLS, and unsafe_code checker", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ocx-rust-layers-"));
    seedValidWorkspace(dir);
  });

  afterEach(() => removeTreeWithRetry(dir));

  test("the repository native/ workspace passes the checker and CLI exits 0", () => {
    const result = checkRustLayers(repoPath("native"));
    expect(result.ok, result.errors.join("\n")).toBe(true);
    expect(result.members.map(m => `${m.name}:${m.layer}`)).toEqual(
      expect.arrayContaining([
        "ocx-protocol:0",
        "ocx-core-wasm:1",
        "ocx-wire:1",
        "ocx-acp:2",
        "opencodex-child:4",
        "ocx-host:4",
        "opencodex-remote-workspace-helper:4",
      ]),
    );

    const cli = runCli(repoPath("native"));
    expect(cli.exitCode, cli.stderr).toBe(0);
    expect(cli.stdout).toContain("check-rust-layers passed");
  });

  test("missing or out-of-range layer metadata fails non-zero", () => {
    writeFile(
      dir,
      "ocx-protocol/Cargo.toml",
      `[package]
name = "ocx-protocol"
version = "0.0.0"
edition = "2024"

[lints]
workspace = true
`,
    );
    const missing = runCli(dir);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("missing [package.metadata.ocx] layer");

    writeFile(
      dir,
      "ocx-protocol/Cargo.toml",
      `[package]
name = "ocx-protocol"
version = "0.0.0"
edition = "2024"

[package.metadata.ocx]
layer = 5

[lints]
workspace = true
`,
    );
    const outOfRange = checkRustLayers(dir);
    expect(outOfRange.ok).toBe(false);
    expect(outOfRange.errors.join("\n")).toContain("invalid [package.metadata.ocx] layer=5");
  });

  test("forbidden upward, same-layer, and workspace-inherited dependency edges fail non-zero", () => {
    // Upward: layer 0 -> layer 1
    writeFile(
      dir,
      "ocx-protocol/Cargo.toml",
      `[package]
name = "ocx-protocol"
version = "0.0.0"
edition = "2024"

[package.metadata.ocx]
layer = 0

[lints]
workspace = true

[dependencies]
ocx-core-wasm = { path = "../ocx-core-wasm" }
`,
    );
    const upward = runCli(dir);
    expect(upward.exitCode).toBe(1);
    expect(upward.stderr).toContain("layer violation: ocx-protocol (layer 0) cannot depend on ocx-core-wasm (layer 1)");

    // Same-layer: layer 4 -> layer 4
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "ocx-host/Cargo.toml",
      `[package]
name = "ocx-host"
version = "0.1.0"
edition = "2024"

[package.metadata.ocx]
layer = 4

[lints]
workspace = true

[dependencies]
opencodex-child = { path = "../ocx-child" }
`,
    );
    const sameLayer = checkRustLayers(dir);
    expect(sameLayer.ok).toBe(false);
    expect(sameLayer.errors.join("\n")).toContain(
      "layer violation: ocx-host (layer 4) cannot depend on opencodex-child (layer 4)",
    );

    // Workspace-inherited upward edge: layer 1 -> layer 2 via [workspace.dependencies]
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "Cargo.toml",
      readFileSync(join(dir, "Cargo.toml"), "utf8") +
        '\n[workspace.dependencies]\nocx-acp = { path = "ocx-acp" }\n',
    );
    writeFile(
      dir,
      "ocx-core-wasm/Cargo.toml",
      readFileSync(join(dir, "ocx-core-wasm/Cargo.toml"), "utf8") + "ocx-acp = { workspace = true }\n",
    );
    const inherited = checkRustLayers(dir);
    expect(inherited.ok).toBe(false);
    expect(inherited.errors.join("\n")).toContain(
      "layer violation: ocx-core-wasm (layer 1) cannot depend on ocx-acp (layer 2)",
    );
  });

  test("ocx-core-wasm purity rejects direct, transitive, and OS-target dependencies", () => {
    // Transitive tokio via ocx-protocol in Cargo.lock
    writeFile(
      dir,
      "Cargo.lock",
      readFileSync(join(dir, "Cargo.lock"), "utf8").replace(
        'name = "ocx-protocol"\nversion = "0.0.0"',
        'name = "ocx-protocol"\nversion = "0.0.0"\ndependencies = ["tokio"]',
      ) +
        '\n[[package]]\nname = "tokio"\nversion = "1.54.2"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
    );
    const transitive = runCli(dir);
    expect(transitive.exitCode).toBe(1);
    expect(transitive.stderr).toContain("ocx-core-wasm purity violation: ocx-core-wasm -> ocx-protocol -> tokio");

    // Platform-specific [target.*] dependencies
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "ocx-core-wasm/Cargo.toml",
      readFileSync(join(dir, "ocx-core-wasm/Cargo.toml"), "utf8") +
        '\n[target.\'cfg(unix)\'.dependencies]\nlibc = "0.2"\n',
    );
    const targetDep = checkRustLayers(dir);
    expect(targetDep.ok).toBe(false);
    expect(targetDep.errors.join("\n")).toContain("platform-specific [target.*]");
  });

  test("single TLS stack policy rejects openssl, native-tls, aws-lc-rs, duplicate rustls, and missing ring", () => {
    for (const forbidden of ["openssl", "native-tls", "aws-lc-rs"]) {
      seedValidWorkspace(dir);
      writeFile(
        dir,
        "Cargo.lock",
        readFileSync(join(dir, "Cargo.lock"), "utf8") +
          `\n[[package]]\nname = "${forbidden}"\nversion = "0.1.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`,
      );
      const res = runCli(dir);
      expect(res.exitCode, forbidden).toBe(1);
      expect(res.stderr, forbidden).toContain(`forbidden TLS crate ${forbidden}`);
    }

    // Forbidden TLS feature in manifest
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "ocx-acp/Cargo.toml",
      readFileSync(join(dir, "ocx-acp/Cargo.toml"), "utf8").replace(
        '"rustls-tls-webpki-roots"',
        '"native-tls"',
      ),
    );
    const featRes = checkRustLayers(dir);
    expect(featRes.ok).toBe(false);
    expect(featRes.errors.join("\n")).toContain("forbidden TLS feature native-tls");

    // Duplicate rustls versions in Cargo.lock
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "Cargo.lock",
      readFileSync(join(dir, "Cargo.lock"), "utf8") +
        '\n[[package]]\nname = "rustls"\nversion = "0.21.12"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\ndependencies = ["ring"]\n',
    );
    const dupRes = checkRustLayers(dir);
    expect(dupRes.ok).toBe(false);
    expect(dupRes.errors.join("\n")).toContain("multiple versions of rustls");

    // rustls without ring dependency
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "Cargo.lock",
      readFileSync(join(dir, "Cargo.lock"), "utf8").replace('dependencies = ["ring"]', "dependencies = []"),
    );
    const noRing = checkRustLayers(dir);
    expect(noRing.ok).toBe(false);
    expect(noRing.errors.join("\n")).toContain("does not depend on ring");
  });

  test("forbid(unsafe_code) ratchet rejects opt-outs, weakened workspace lints, and allow attributes", () => {
    // Non-exempt crate dropping [lints] workspace = true
    writeFile(
      dir,
      "ocx-host/Cargo.toml",
      readFileSync(join(dir, "ocx-host/Cargo.toml"), "utf8").replace(
        "[lints]\nworkspace = true",
        '[lints.clippy]\ndisallowed_methods = "deny"',
      ),
    );
    const optOut = runCli(dir);
    expect(optOut.exitCode).toBe(1);
    expect(optOut.stderr).toContain("must set [lints] workspace = true");

    // Weakening [workspace.lints.rust] unsafe_code
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "Cargo.toml",
      readFileSync(join(dir, "Cargo.toml"), "utf8").replace('unsafe_code = "forbid"', 'unsafe_code = "warn"'),
    );
    const weakened = checkRustLayers(dir);
    expect(weakened.ok).toBe(false);
    expect(weakened.errors.join("\n")).toContain('unsafe_code = "forbid"');

    // Inner #![allow(unsafe_code)] in non-exempt crate
    seedValidWorkspace(dir);
    writeFile(dir, "ocx-host/src/lib.rs", "#![allow(unsafe_code)]\n");
    const allowAttr = checkRustLayers(dir);
    expect(allowAttr.ok).toBe(false);
    expect(allowAttr.errors.join("\n")).toContain("weakens unsafe_code lint");

    // Exempt crate losing unsafe_op_in_unsafe_fn = "deny"
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "ocx-child/Cargo.toml",
      readFileSync(join(dir, "ocx-child/Cargo.toml"), "utf8").replace(
        'unsafe_op_in_unsafe_fn = "deny"',
        'unsafe_op_in_unsafe_fn = "allow"',
      ),
    );
    const exemptWeak = checkRustLayers(dir);
    expect(exemptWeak.ok).toBe(false);
    expect(exemptWeak.errors.join("\n")).toContain('unsafe_op_in_unsafe_fn = "deny"');
  });

  test("deny.toml policy rejects missing file, copyleft allow, missing TLS bans, and unknown sources", () => {
    rmSync(join(dir, "deny.toml"));
    expect(checkRustLayers(dir).ok).toBe(false);

    seedValidWorkspace(dir);
    writeFile(
      dir,
      "deny.toml",
      readFileSync(join(dir, "deny.toml"), "utf8").replace('"MIT",', '"MIT",\n  "GPL-3.0-only",'),
    );
    const copyleft = checkRustLayers(dir);
    expect(copyleft.ok).toBe(false);
    expect(copyleft.errors.join("\n")).toContain("copyleft license");

    seedValidWorkspace(dir);
    writeFile(
      dir,
      "Cargo.lock",
      readFileSync(join(dir, "Cargo.lock"), "utf8") +
        '\n[[package]]\nname = "rogue"\nversion = "0.1.0"\nsource = "git+https://example.invalid/rogue.git"\n',
    );
    const rogueSource = checkRustLayers(dir);
    expect(rogueSource.ok).toBe(false);
    expect(rogueSource.errors.join("\n")).toContain("disallowed source");

    // allow-git must enforce URL path boundaries (never match repo-evil for repo)
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "deny.toml",
      readFileSync(join(dir, "deny.toml"), "utf8").replace(
        "allow-git = []",
        'allow-git = ["https://example.invalid/org/repo"]',
      ),
    );
    writeFile(
      dir,
      "Cargo.lock",
      readFileSync(join(dir, "Cargo.lock"), "utf8") +
        '\n[[package]]\nname = "evil"\nversion = "0.1.0"\nsource = "git+https://example.invalid/org/repo-evil"\n',
    );
    const boundary = checkRustLayers(dir);
    expect(boundary.ok).toBe(false);
    expect(boundary.errors.join("\n")).toContain("disallowed source");

    // [advisories] and complete TLS ban list enforcement
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "deny.toml",
      readFileSync(join(dir, "deny.toml"), "utf8").replace('yanked = "deny"', 'yanked = "warn"'),
    );
    expect(checkRustLayers(dir).errors.join("\n")).toContain("[advisories]");
  });

  test("nested crates, nested workspaces, rogue excludes, grouped unsafe attrs, and [features] TLS bypasses fail", () => {
    // Non-allowlisted [workspace].exclude entry
    writeFile(
      dir,
      "Cargo.toml",
      readFileSync(join(dir, "Cargo.toml"), "utf8").replace(
        'exclude = ["goat2"]',
        'exclude = ["goat2", "ocx-rogue"]',
      ),
    );
    writeFile(dir, "ocx-rogue/Cargo.toml", '[package]\nname = "ocx-rogue"\nversion = "0.1.0"\n');
    const excluded = runCli(dir);
    expect(excluded.exitCode).toBe(1);
    expect(excluded.stderr).toContain("disallowed entry ocx-rogue");
    expect(excluded.stderr).toContain("native/ocx-rogue/Cargo.toml is not listed");

    // Nested workspace and nested crate under native/sub/
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "sub/Cargo.toml",
      '[workspace]\nmembers = ["rogue-nested"]\n[workspace.lints.clippy]\ndisallowed_methods = "allow"\n',
    );
    writeFile(
      dir,
      "sub/rogue-nested/Cargo.toml",
      '[package]\nname = "rogue-nested"\nversion = "0.1.0"\n[lints]\nworkspace = true\n',
    );
    const nested = checkRustLayers(dir);
    expect(nested.ok).toBe(false);
    expect(nested.errors.join("\n")).toContain("nested [workspace]");
    expect(nested.errors.join("\n")).toContain("native/sub/rogue-nested/Cargo.toml is not listed");

    // Grouped and outer unsafe_code attributes
    for (const attr of ["#[allow(unsafe_code)]", "#![allow(unused, unsafe_code)]", "#![expect(unsafe_code)]"]) {
      seedValidWorkspace(dir);
      writeFile(dir, "ocx-host/src/lib.rs", `${attr}\npub fn x() {}\n`);
      const res = checkRustLayers(dir);
      expect(res.ok, attr).toBe(false);
      expect(res.errors.join("\n"), attr).toContain("weakens unsafe_code lint");
    }

    // Crate-level [features] enabling forbidden TLS feature
    seedValidWorkspace(dir);
    writeFile(
      dir,
      "ocx-acp/Cargo.toml",
      readFileSync(join(dir, "ocx-acp/Cargo.toml"), "utf8") +
        '\n[features]\nalt-tls = ["reqwest/native-tls"]\n',
    );
    const crateFeat = checkRustLayers(dir);
    expect(crateFeat.ok).toBe(false);
    expect(crateFeat.errors.join("\n")).toContain("enables forbidden TLS feature reqwest/native-tls");
  });
});
