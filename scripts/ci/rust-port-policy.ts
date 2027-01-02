import { createHash } from "node:crypto";

// Run in the always-on selector. A new crate cannot opt out by omitting the lint table.
const workflow = ".github/workflows/rust-crates.yml";
const config = "native/clippy.toml";
const platform = "native/ocx-child/src/platform.rs";
export const PORT_INPUTS = [
  config,
  "native/deny.toml",
  "scripts/check-rust-layers.ts",
  "scripts/ci/rust-port-policy.ts",
  "scripts/ci/check-port-lints.ts",
];
const methods = [
  "tokio::spawn", "std::process::exit", "std::env::var", "std::process::Command::new",
  "std::os::unix::process::CommandExt::pre_exec",
];

// These partial upstream copies cannot carry local attributes. The expectations
// on their module declarations cover ONLY these reviewed bytes (ignoring CRLF).
// Remove the corresponding entry when the copy and its expectation go away.
const reviewedCopies = {
  "agents/grok_xai_oauth.rs": "08a542bb5161c8fb57af0723b32b8109d316f2b84c293f5ebd1941da7f4aee05",
  "agents/grok_xai_oauth_tests.rs": "6434cb0979f46b85498f0149db24dbe9bd4e2d481818e9bc3a5cc783020719e4",
};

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
  if (paths.includes("native/rust-toolchain.toml")) {
    throw new Error(`Pin the Rust toolchain only in ${workflow} (env.RUST_VERSION). Remove native/rust-toolchain.toml.`);
  }
  const rules = Bun.TOML.parse(read(config)) as { "disallowed-methods"?: { path: string }[] };
  for (const method of methods) {
    if (!rules["disallowed-methods"]?.some(rule => rule.path === method)) {
      throw new Error(`${config} must disallow ${method}`);
    }
  }
  type ParsedManifest = {
    workspace?: {
      members?: unknown;
      exclude?: unknown;
      lints?: { clippy?: { disallowed_methods?: unknown } };
    };
    lints?: { workspace?: unknown; clippy?: { disallowed_methods?: unknown } };
  };
  const parsedCache = new Map<string, ParsedManifest>();
  const parseManifest = (manifestPath: string): ParsedManifest => {
    const cached = parsedCache.get(manifestPath);
    if (cached) return cached;
    const parsed = Bun.TOML.parse(read(manifestPath)) as ParsedManifest;
    parsedCache.set(manifestPath, parsed);
    return parsed;
  };
  const resolveWorkspaceDisallowed = (crateDir: string): unknown => {
    let cursor = crateDir;
    while (cursor === "native" || cursor.startsWith("native/")) {
      const candidate = cursor + "/Cargo.toml";
      if (paths.includes(candidate)) {
        const manifest = parseManifest(candidate);
        if (manifest.workspace && typeof manifest.workspace === "object") {
          return manifest.workspace.lints?.clippy?.disallowed_methods;
        }
      }
      const slash = cursor.lastIndexOf("/");
      if (slash < 0) break;
      cursor = cursor.slice(0, slash);
    }
    return undefined;
  };
  for (const dir of owned) {
    const file = dir + "/Cargo.toml";
    const { lints } = parseManifest(file);
    const effective = lints?.workspace === true ? resolveWorkspaceDisallowed(dir) : lints?.clippy?.disallowed_methods;
    if (effective !== "deny") {
      throw new Error(`${file} must set [lints.clippy] disallowed_methods = "deny" or inherit workspace lints`);
    }
    const shadow = paths.find(path => path !== config && /\/\.?clippy\.toml$/.test(path) && (dir + "/").startsWith(path.slice(0, path.lastIndexOf("/") + 1)));
    if (shadow) throw new Error(`${shadow} shadows ${config}`);
  }
  for (const [name, digest] of Object.entries(reviewedCopies)) {
    const file = "native/ocx-acp/src/engine_acp/" + name;
    if (!paths.includes(file) || createHash("sha256").update(read(file).replaceAll("\r\n", "\n")).digest("hex") !== digest) {
      throw new Error(file + " changed under a module-wide expectation. Please review the Clippy exception.");
    }
  }
  if (paths.includes(platform)) checkPreExec(read(platform));
}
