// Run after the ocx-host build so the locked Tokio release is available offline.
// Keep this independent of the Bun suite, whose workers need no Rust installation.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const host = join(root, "native/ocx-host");
const target = join(host, "target");
const read = (file: string) => Bun.TOML.parse(readFileSync(join(host, file), "utf8"));
const lock = read("Cargo.lock") as { package: { name: string; version: string }[] };
const tokio = lock.package.find(pkg => pkg.name === "tokio")!.version;
const { lints } = read("Cargo.toml") as { lints: { clippy: { disallowed_methods: string } } };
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
mkdirSync(target, { recursive: true });
const cwd = mkdtempSync(join(target, "port-lints-"));
function cargo(...args: string[]) {
  return Bun.spawnSync(["cargo", ...args], {
    cwd, env: { ...process.env, CARGO_INCREMENTAL: "0", CARGO_TARGET_DIR: join(cwd, "target") },
    stdout: "pipe", stderr: "pipe",
  });
}
try {
  writeFileSync(join(cwd, "Cargo.toml"), `[package]
name = "port-lint-controls"
version = "0.0.0"
edition = "2024"
[lib]
path = "lib.rs"
[dependencies]
tokio = { version = "=${tokio}", features = ["rt"] }
[lints.clippy]
disallowed_methods = "${lints.clippy.disallowed_methods}"
[profile.dev]
debug = false
`);
  const names = Object.keys(cases);
  writeFileSync(join(cwd, "lib.rs"), names.map(name => `pub mod ${name};`).join("\n"));
  for (const [name, call] of Object.entries(cases)) {
    const argument = name === "pre_exec" ? "cmd: &mut std::process::Command" : "";
    writeFileSync(join(cwd, name + ".rs"), `pub fn probe(${argument}) { ${call} }\n`);
  }
  const locked = cargo("generate-lockfile", "--offline");
  if (!locked.success) throw new Error(locked.stderr.toString());
  const result = cargo("clippy", "--offline", "--locked", "--all-targets", "--message-format=json", "--", "-D", "warnings");
  const rejected = new Set<string>();
  for (const line of result.stdout.toString().trim().split("\n").filter(Boolean)) {
    const message = JSON.parse(line).message;
    if (message?.level !== "error") continue;
    if (message.code?.code !== "clippy::disallowed_methods") throw new Error(message.rendered);
    for (const span of message.spans) if (span.is_primary) rejected.add(span.file_name);
  }
  if (result.exitCode !== 101 || names.some(name => !rejected.has(name + ".rs"))) {
    throw new Error(`Expected a disallowed_methods error in each module, got ${[...rejected]}\n${result.stderr}`);
  }
  console.log("Clippy rejected each control:", names.join(", "));
  // An imported package must accept the same calls under -D warnings. Copy
  // the generated config into the probe rather than writing to the import.
  writeFileSync(join(cwd, "clippy.toml"), readFileSync(join(root, "native/goat2/clippy.toml")));
  const family = cargo("clippy", "--offline", "--locked", "--all-targets", "--", "-D", "warnings");
  if (!family.success) throw new Error(family.stderr.toString());
  console.log("The imported workspace configuration accepted all controls.");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
