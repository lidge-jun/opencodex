// Run in the always-on selector. A new crate cannot opt out by omitting the lint table.
const workflow = ".github/workflows/rust-crates.yml";
const pin = "native/rust-toolchain.toml";
const config = "native/clippy.toml";
const platform = "native/ocx-child/src/platform.rs";
export const PORT_INPUTS = [config, pin, "scripts/ci/rust-port-policy.ts", "scripts/ci/check-port-lints.ts"];
const methods = [
  "tokio::spawn", "std::process::exit", "std::env::var", "std::process::Command::new",
  "std::os::unix::process::CommandExt::pre_exec",
];

function requireRust(version: unknown, path: string) {
  const parts = typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/.exec(version);
  if (!parts || Number(parts[1]) < 1 || (parts[1] === "1" && Number(parts[2]) < 95)) {
    throw new Error(`${path} must configure a numeric Rust version >= 1.95`);
  }
}

// Only this exact setsid callback is grandfathered. Removal retires the exception.
export function checkPreExec(source: string, now = Date.now()) {
  const marker = "PH-14 expires 2027-06-30";
  const calls = source.match(/\bpre_exec\b/g) ?? [];
  if (!calls.length && !source.includes("PH-14 expires")) return;
  const owner = source.match(/^pub fn spawn_detached_serve\([\s\S]*?^}/m)?.[0] ?? "";
  const body = owner.replace(/\s+/g, " ");
  const expected = `#[expect( clippy::disallowed_methods, reason = "${marker}: detach with setsid before exec" )] cmd.pre_exec(|| { let _ = setsid(); Ok(()) });`;
  if (calls.length !== 1 || !body.includes(expected) || source.split("PH-14 expires").length !== 2) {
    throw new Error(`${platform} permits only the documented pre_exec callback in spawn_detached_serve`);
  }
  if (now >= Date.parse("2027-06-30T00:00:00Z")) throw new Error(`${platform} pre_exec exception expired`);
}

export function checkPortPolicy(paths: readonly string[], owned: readonly string[], read: (file: string) => string) {
  const { env } = Bun.YAML.parse(read(workflow)) as { env?: { RUST_VERSION?: unknown } };
  requireRust(env?.RUST_VERSION, workflow);
  if (paths.includes(pin)) {
    const { toolchain } = Bun.TOML.parse(read(pin)) as { toolchain?: { channel?: unknown } };
    requireRust(toolchain?.channel, pin);
  }
  const rules = Bun.TOML.parse(read(config)) as { "disallowed-methods"?: { path: string }[] };
  for (const method of methods) {
    if (!rules["disallowed-methods"]?.some(rule => rule.path === method)) {
      throw new Error(`${config} must disallow ${method}`);
    }
  }
  for (const dir of owned) {
    const file = dir + "/Cargo.toml";
    const { lints } = Bun.TOML.parse(read(file)) as { lints?: { clippy?: { disallowed_methods?: unknown } } };
    if (lints?.clippy?.disallowed_methods !== "deny") {
      throw new Error(`${file} must set [lints.clippy] disallowed_methods = "deny"`);
    }
    const shadow = paths.find(path => path !== config && /\/\.?clippy\.toml$/.test(path) && (dir + "/").startsWith(path.slice(0, path.lastIndexOf("/") + 1)));
    if (shadow) throw new Error(`${shadow} shadows ${config}`);
  }
  if (paths.includes(platform)) checkPreExec(read(platform));
}
