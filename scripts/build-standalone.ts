import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { isStandaloneTarget, standaloneExecutableName } from "./standalone-targets";
import { stageStandaloneKeyringAddon } from "./standalone-keyring";
import { rewriteMachOUuidFile } from "./lib/macho-uuid";
import { parseEmbeddedManifest } from "../src/routing/compatibility/version";

function hostTarget(): string {
  const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `bun-${platform}-${arch}`;
}

function argumentValue(name: string): string | undefined {
  const index = Bun.argv.indexOf(name);
  return index >= 0 ? Bun.argv[index + 1] : undefined;
}

const target = argumentValue("--target") ?? hostTarget();
if (!isStandaloneTarget(target)) {
  throw new Error(`Unsupported standalone target: ${target}`);
}

const repoRoot = resolve(import.meta.dir, "..");
const manifestPath = join(repoRoot, "src", "generated", "compatibility-version.json");
if (!existsSync(manifestPath)) throw new Error("Compatibility manifest missing; run bun run prepare:package");
const compatibilityManifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
if (!parseEmbeddedManifest(compatibilityManifest)) {
  throw new Error(`Invalid compatibility manifest at ${manifestPath}; run bun run prepare:package`);
}
const guiDist = join(repoRoot, "gui", "dist");
if (!existsSync(join(guiDist, "index.html"))) {
  throw new Error("gui/dist is missing; run `bun run build:gui` first");
}

const output = resolve(argumentValue("--out") ?? join(repoRoot, "dist", "standalone", target));
mkdirSync(output, { recursive: true });
const executable = join(output, standaloneExecutableName(target));

// Pre-bundle worker entrypoints so compiled binaries can spawn them from Blob
// URLs: oven-sh/bun#29124 breaks nested worker entrypoints resolved from
// $bunfs, so `new Worker(new URL(...))` dies with ModuleNotFound otherwise.
const WORKER_ENTRIES: Record<string, string> = {
  "windows-native-principal-worker": join(repoRoot, "src", "lib", "windows-native-principal-worker.ts"),
  "policy-worker": join(repoRoot, "src", "storage", "policy-worker.ts"),
  "restore-worker": join(repoRoot, "src", "storage", "restore-worker.ts"),
  "history-worker": join(repoRoot, "src", "codex", "history-worker.ts"),
  "cli-update-worker": join(repoRoot, "src", "codex", "cli-update-worker.ts"),
  "request-history-rebuild-worker": join(repoRoot, "src", "routing", "history", "rebuild-worker.ts"),
  "usage-ledger-compaction-worker": join(repoRoot, "src", "usage", "ledger-compaction-worker.ts"),
};
const workerBundles: Record<string, string> = {};
const workerOut = join(output, ".worker-bundles");
for (const [key, entry] of Object.entries(WORKER_ENTRIES)) {
  if (key === "cli-update-worker") {
    // The installer itself is a Blob worker. It cannot fetch a sibling by URL.
    // Give it only its Windows principal worker, never the recursive parent table.
    const principal = workerBundles["windows-native-principal-worker"];
    if (!principal) throw new Error("Windows principal worker must be built before the CLI update worker");
    const nested = await Bun.build({
      entrypoints: [entry], target: "bun", outdir: workerOut,
      files: {
        [join(repoRoot, "src", "generated", "worker-bundles.gen.ts")]:
          `export const WORKER_BUNDLES = ${JSON.stringify({ "windows-native-principal-worker": principal })};\n`,
      },
    });
    if (!nested.success || nested.outputs.length !== 1) throw new Error("Could not bundle the CLI update worker");
    workerBundles[key] = await nested.outputs[0]!.text();
    continue;
  }
  const bundled = Bun.spawnSync([process.execPath, "build", entry, "--target", "bun", "--outdir", workerOut], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (bundled.exitCode !== 0) process.exit(bundled.exitCode ?? 1);
  const name = `${basename(entry, ".ts")}.js`;
  workerBundles[key] = readFileSync(join(workerOut, name), "utf8");
}
// Override only the compiler's view. The tracked placeholder can be open in a
// source process or another target's build for the entire compile.
await Bun.build({
  entrypoints: [join(repoRoot, "src", "cli", "standalone-entry.ts")],
  target: "bun",
  files: {
    [join(repoRoot, "src", "generated", "compatibility-embedded.gen.ts")]:
      `export const EMBEDDED_COMPATIBILITY_MANIFEST = ${JSON.stringify(compatibilityManifest)};\n`,
    [join(repoRoot, "src", "generated", "worker-bundles.gen.ts")]:
      `export const WORKER_BUNDLES = ${JSON.stringify(workerBundles)};\n`,
  },
  // Explicitly cross-compiling for the host can yield an unlaunchable binary.
  compile: target === hostTarget() ? { outfile: executable } : { target, outfile: executable },
});

// Rewrite each thin Darwin executable before signing or combining universal slices.
if (target.startsWith("bun-darwin-")) {
  const { version } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
  if (typeof version !== "string" || !version) throw new Error("package.json version is missing");
  const arch = target === "bun-darwin-arm64" ? "arm64" : "x86_64";
  rewriteMachOUuidFile(executable, "opencodex", version, arch);
}

// N-API binaries cannot execute from Bun's virtual `$bunfs`. Keep the exact target addon outside
// the compiled executable so source/npm resolution and packaged resolution share one binding API.
stageStandaloneKeyringAddon(repoRoot, output, target);

// bun's ad-hoc linker signature does not always cover the embedded payload;
// macOS kills the executable on launch (SIGKILL) unless it is re-signed.
if (process.platform === "darwin") {
  const sign = Bun.spawnSync(["codesign", "--force", "--sign", "-", executable], { stdout: "inherit", stderr: "inherit" });
  if (sign.exitCode !== 0) process.exit(sign.exitCode ?? 1);
}

cpSync(guiDist, join(output, "gui", "dist"), { recursive: true });
const digest = createHash("sha256").update(readFileSync(executable)).digest("hex");
writeFileSync(join(output, "SHA256SUMS"), `${digest}  ${executable.split(/[\\/]/).pop()}\n`);
console.log(`Built ${executable}`);
