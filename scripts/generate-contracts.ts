#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface GeneratedBundle {
  ts: Record<string, string>;
  schemas: Record<string, string>;
}

const BIGINT_TOKEN_RE = /\bbigint\b/i;
const EXPECTED_SCHEMA_DRAFT = "https://json-schema.org/draft/2020-12/schema";
const MIN_RUST_MINOR = 90;

export function assertNoBigIntInGeneratedTs(files: Readonly<Record<string, string>>): void {
  const offenders: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    if (BIGINT_TOKEN_RE.test(content)) {
      offenders.push(name);
    }
  }
  if (offenders.length > 0) {
    throw new Error(`Generated TypeScript contains forbidden bigint token: ${offenders.join(", ")}`);
  }
}

export function validateGeneratedBundle(bundle: GeneratedBundle): void {
  if (!bundle || typeof bundle !== "object" || !bundle.ts || !bundle.schemas) {
    throw new Error("Invalid contract bundle payload from ocx-contracts-gen");
  }
  const tsEntries = Object.entries(bundle.ts);
  const schemaEntries = Object.entries(bundle.schemas);
  if (tsEntries.length === 0 || schemaEntries.length === 0) {
    throw new Error("Generated contract bundle must contain both TypeScript and JSON Schema outputs");
  }
  assertNoBigIntInGeneratedTs(bundle.ts);
  for (const [name, content] of tsEntries) {
    if (!name.endsWith(".ts") || name.includes("/") || name.includes("\\")) {
      throw new Error(`Unexpected generated TS filename: ${name}`);
    }
    if (!content.endsWith("\n")) {
      throw new Error(`Generated TS file lacks trailing newline: ${name}`);
    }
  }
  for (const [name, content] of schemaEntries) {
    if (!name.endsWith(".json") || name.includes("/") || name.includes("\\")) {
      throw new Error(`Unexpected generated schema filename: ${name}`);
    }
    if (!content.endsWith("\n")) {
      throw new Error(`Generated schema lacks trailing newline: ${name}`);
    }
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (parsed.$schema !== EXPECTED_SCHEMA_DRAFT) {
      throw new Error(`Schema ${name} must declare Draft 2020-12 $schema`);
    }
    if (!parsed.$defs || typeof parsed.$defs !== "object") {
      throw new Error(`Schema ${name} must declare $defs`);
    }
  }
}

function parseRustVersion(output: string): { major: number; minor: number } | null {
  const match = /^rustc\s+(\d+)\.(\d+)\.\d+/.exec(output.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

function meetsRustFloor(version: { major: number; minor: number } | null): boolean {
  return version !== null && (version.major > 1 || (version.major === 1 && version.minor >= MIN_RUST_MINOR));
}

export function resolveRustBinary(
  tool: "cargo" | "rustc" | "rustup",
  env: Record<string, string | undefined> = process.env,
): string {
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const cargoHome = env.CARGO_HOME?.trim();
  if (cargoHome) {
    const candidate = join(cargoHome, "bin", `${tool}${exeSuffix}`);
    if (existsSync(candidate)) return candidate;
  }
  const onPath = env.PATH !== undefined ? Bun.which(tool, { PATH: env.PATH }) : Bun.which(tool);
  if (onPath) return onPath;
  const realHome = env.OCX_REAL_HOME?.trim() || userInfo().homedir;
  const fallback = join(realHome, ".cargo", "bin", `${tool}${exeSuffix}`);
  return existsSync(fallback) ? fallback : tool;
}

function probeRustcVersion(rustcBin: string, env: Record<string, string | undefined>): { major: number; minor: number } | null {
  const rustc = Bun.spawnSync([rustcBin, "--version"], { env, stdout: "pipe", stderr: "pipe" });
  return rustc.success ? parseRustVersion(rustc.stdout.toString()) : null;
}

export function resolveCargoEnv(
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv, CARGO_INCREMENTAL: "0" };
  if (env.RUSTUP_TOOLCHAIN) return env;
  const rustcBin = resolveRustBinary("rustc", env);
  if (meetsRustFloor(probeRustcVersion(rustcBin, env))) return env;
  const rustupBin = resolveRustBinary("rustup", env);
  const list = Bun.spawnSync([rustupBin, "toolchain", "list"], { env, stdout: "pipe", stderr: "pipe" });
  if (!list.success) return env;
  const candidates = list.stdout
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter(Boolean);
  const ordered = [
    ...candidates.filter((tc) => /^1\.9[5-9]|^1\.\d{3,}|^2\./.test(tc)),
    ...candidates.filter((tc) => /^stable\b/.test(tc)),
    ...candidates.filter((tc) => !/^1\.9[5-9]|^1\.\d{3,}|^2\.|^stable\b/.test(tc)),
  ];
  for (const toolchain of ordered) {
    if (meetsRustFloor(probeRustcVersion(rustcBin, { ...env, RUSTUP_TOOLCHAIN: toolchain }))) {
      env.RUSTUP_TOOLCHAIN = toolchain;
      return env;
    }
  }
  return env;
}

export function emitContractBundle(
  repoRoot: string,
  baseEnv: Record<string, string | undefined> = process.env,
  cargoBin?: string,
): GeneratedBundle {
  const env = resolveCargoEnv(baseEnv);
  const cargoExe = cargoBin ?? resolveRustBinary("cargo", env);
  const manifest = join(repoRoot, "native", "ocx-contracts", "Cargo.toml");
  const result = Bun.spawnSync(
    [cargoExe, "run", "--quiet", "--locked", "--manifest-path", manifest, "--bin", "ocx-contracts-gen", "--", "emit-json"],
    { cwd: repoRoot, env, stdout: "pipe", stderr: "pipe" },
  );
  if (!result.success) {
    throw new Error(`ocx-contracts-gen emit-json failed:\n${result.stderr.toString().trim()}`);
  }
  const bundle = JSON.parse(result.stdout.toString()) as GeneratedBundle;
  validateGeneratedBundle(bundle);
  return bundle;
}

function listEntries(dir: string): Array<{ name: string; isFile: boolean }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .map((entry) => ({ name: entry.name, isFile: entry.isFile() }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function syncDirectory(
  dir: string,
  relPrefix: string,
  expected: Readonly<Record<string, string>>,
  mode: "write" | "check",
): string[] {
  const diffs: string[] = [];
  const expectedNames = Object.keys(expected).sort();
  const expectedSet = new Set(expectedNames);
  const existingEntries = listEntries(dir);
  const nonFileNames = new Set<string>();

  for (const entry of existingEntries) {
    if (!expectedSet.has(entry.name)) {
      diffs.push(entry.isFile ? `extra file: ${relPrefix}/${entry.name}` : `extra entry: ${relPrefix}/${entry.name}`);
      if (mode === "write") rmSync(join(dir, entry.name), { recursive: true, force: true });
    } else if (!entry.isFile) {
      nonFileNames.add(entry.name);
      diffs.push(`non-file entry: ${relPrefix}/${entry.name}`);
      if (mode === "write") rmSync(join(dir, entry.name), { recursive: true, force: true });
    }
  }

  for (const name of expectedNames) {
    const target = join(dir, name);
    const want = expected[name]!;
    const current = !nonFileNames.has(name) && existsSync(target)
      ? readFileSync(target, "utf8").replace(/\r\n/g, "\n")
      : null;
    if (current !== want) {
      if (!nonFileNames.has(name)) {
        diffs.push(current === null ? `missing file: ${relPrefix}/${name}` : `drifted file: ${relPrefix}/${name}`);
      }
      if (mode === "write") {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, want, "utf8");
      }
    }
  }
  return diffs;
}

export function syncContractFiles(
  repoRoot: string,
  bundle: GeneratedBundle,
  mode: "write" | "check",
): { ok: boolean; diffs: string[] } {
  validateGeneratedBundle(bundle);
  const diffs = [
    ...syncDirectory(join(repoRoot, "src", "generated", "contracts"), "src/generated/contracts", bundle.ts, mode),
    ...syncDirectory(join(repoRoot, "schemas"), "schemas", bundle.schemas, mode),
  ];
  return { ok: diffs.length === 0, diffs };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const checkMode = args.includes("--check");
  const unexpected = args.filter((arg) => arg !== "--check");
  if (unexpected.length > 0) {
    console.error("usage: bun scripts/generate-contracts.ts [--check]");
    process.exit(2);
  }
  const repoRoot = resolve(import.meta.dir, "..");
  const bundle = emitContractBundle(repoRoot);
  const total = Object.keys(bundle.ts).length + Object.keys(bundle.schemas).length;
  const result = syncContractFiles(repoRoot, bundle, checkMode ? "check" : "write");
  if (checkMode) {
    if (!result.ok) {
      for (const diff of result.diffs) console.error(`  - ${diff}`);
      console.error(`contracts:check failed: ${result.diffs.length} drift finding(s). Run: bun run contracts:generate`);
      process.exit(1);
    }
    console.log(`contracts:check passed: 0 diff across ${total} generated files`);
  } else {
    console.log(`contracts:generate wrote ${total} deterministic contract files (${result.diffs.length} updated)`);
  }
}
