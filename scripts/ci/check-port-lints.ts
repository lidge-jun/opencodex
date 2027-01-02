// Run after the ocx-host build so the locked Tokio release is available offline.
// Keep this independent of the Bun suite, whose workers need no Rust installation.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const nativeDir = join(root, "native");
const host = join(nativeDir, "ocx-host");
const read = (file: string) => Bun.TOML.parse(readFileSync(file, "utf8"));
const lock = read(join(nativeDir, "Cargo.lock")) as { package: { name: string; version: string }[] };
const tokio = lock.package.find(pkg => pkg.name === "tokio")!.version;
const hostManifest = read(join(host, "Cargo.toml")) as {
  lints?: { workspace?: boolean; clippy?: { disallowed_methods?: string } };
};
const workspaceManifest = read(join(nativeDir, "Cargo.toml")) as {
  workspace?: { lints?: { clippy?: { disallowed_methods?: string } } };
};
const disallowedMethodsLevel = hostManifest.lints?.workspace
  ? workspaceManifest.workspace?.lints?.clippy?.disallowed_methods
  : hostManifest.lints?.clippy?.disallowed_methods;
if (disallowedMethodsLevel !== "deny") {
  throw new Error(`expected disallowed_methods = "deny" for ocx-host, got ${String(disallowedMethodsLevel)}`);
}
const cases = {
  spawn: "use tokio::spawn as start; drop(start(async {}));",
  exit: "use std::process::exit as stop; stop(1);",
  env: 'use std::env::var as read; drop(read("HOME"));',
  command: 'use std::process::Command as Cmd; drop(Cmd::new("test"));',
  ...(process.platform === "win32" ? {} : {
    pre_exec: "use std::os::unix::process::CommandExt; unsafe { cmd.pre_exec(|| Ok(())); }",
  }),
};

const preflight = Bun.spawnSync([process.execPath, "scripts/rust-preflight.mjs"], { cwd: root, stdout: "inherit", stderr: "inherit" });
if (!preflight.success) process.exit(1);
// Match CI's working directory and let Clippy discover each ancestor config.
function probe(parent: string, disallowed: boolean) {
  const target = join(parent, "target");
  mkdirSync(target, { recursive: true });
  const dir = mkdtempSync(join(target, "port-lints-"));
  const manifest = join(dir, "Cargo.toml");
  const env: NodeJS.ProcessEnv = { ...process.env, CARGO_INCREMENTAL: "0", CARGO_TARGET_DIR: join(dir, "target") };
  delete env.CLIPPY_CONF_DIR;
  const cargo = (command: string, ...args: string[]) => Bun.spawnSync(
    ["cargo", command, "--offline", "--manifest-path", manifest, ...args],
    { cwd: root, env, stdout: "pipe", stderr: "pipe" },
  );
  try {
    // Keep the temporary package out of the enclosing family workspace.
    writeFileSync(manifest, `[workspace]
[package]
name = "port-lint-controls"
version = "0.0.0"
edition = "2024"
[lib]
path = "lib.rs"
[dependencies]
tokio = { version = "=${tokio}", features = ["rt"] }
[lints.clippy]
disallowed_methods = "${disallowedMethodsLevel}"
[profile.dev]
debug = false
`);
    writeFileSync(join(dir, "lib.rs"), "");
    const locked = cargo("generate-lockfile");
    if (!locked.success) throw new Error(locked.stderr.toString());
    for (const [name, call] of Object.entries(cases)) {
      const argument = name === "pre_exec" ? "cmd: &mut std::process::Command" : "";
      writeFileSync(join(dir, name + ".rs"), `pub fn probe(${argument}) { ${call} }\n`);
      writeFileSync(join(dir, "lib.rs"), `pub mod ${name};\n`);
      const result = cargo("clippy", "--locked", "--all-targets", "--message-format=json", "--", "-D", "warnings");
      let rejected = false;
      for (const line of result.stdout.toString().split("\n").filter(Boolean)) {
        const message = JSON.parse(line).message;
        if (message?.level !== "error") continue;
        if (!disallowed || message.code?.code !== "clippy::disallowed_methods") throw new Error(message.rendered);
        for (const span of message.spans) {
          if (span.is_primary && basename(span.file_name) === name + ".rs") rejected = true;
        }
      }
      if (result.exitCode !== (disallowed ? 101 : 0) || rejected !== disallowed) {
        throw new Error(`Unexpected Clippy result for ${name} under ${basename(parent)}: ${result.exitCode}\n${result.stderr}`);
      }
      console.log(basename(parent), name, rejected ? "rejected" : "accepted");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

probe(host, true);
probe(join(root, "native/goat2"), false);
