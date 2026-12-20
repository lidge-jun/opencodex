import { expect, test } from "bun:test";
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { repoPath } from "../helpers/repo-root";

const script = await Bun.file(repoPath("scripts", "build-standalone.ts")).text();
const targets = await Bun.file(repoPath("scripts", "standalone-targets.ts")).text();

test("standalone build script exposes supported targets and packaging contract", () => {
  // The target list lives in the shared module the release verifier also reads;
  // the build script consumes it rather than restating it.
  expect(script).toContain("./standalone-targets");
  for (const target of [
    "bun-darwin-arm64",
    "bun-darwin-x64",
    "bun-windows-x64",
    "bun-linux-x64",
    "bun-linux-arm64",
  ]) expect(targets).toContain(target);
  expect(script).toContain("gui/dist");
  expect(script).toContain("stageStandaloneKeyringAddon");
  expect(script).toContain("SHA256SUMS");
});

test("standalone compilation embeds a working worker without touching the checkout on success or failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-standalone-workers-"));
  function put(path: string, contents: string): string {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    return file;
  }
  function build(directory: string) {
    return Bun.spawnSync([process.execPath, "scripts/build-standalone.ts", "--out", directory], { cwd: root, timeout: SPAWN_BUDGET_MS });
  }
  try {
    put("scripts/build-standalone.ts", script);
    put("scripts/standalone-targets.ts", targets);
    put("scripts/lib/macho-uuid.ts", readFileSync(repoPath("scripts", "lib", "macho-uuid.ts"), "utf8"));
    put("package.json", JSON.stringify({ version: "1.0.0" }));
    put("scripts/standalone-keyring.ts", "export function stageStandaloneKeyringAddon() {}");
    put("src/routing/compatibility/version.ts", "export function parseEmbeddedManifest(value) { return value; }");
    put("src/generated/compatibility-version.json", JSON.stringify({ marker: "embedded-at-build" }));
    put("src/generated/compatibility-embedded.gen.ts", "export const EMBEDDED_COMPATIBILITY_MANIFEST = null;\n");
    put("gui/dist/index.html", "fixture");
    const original = "export const WORKER_BUNDLES = {}; // local edits survive the build\n";
    const generated = put("src/generated/worker-bundles.gen.ts", original);
    for (const worker of ["storage/policy-worker", "storage/restore-worker", "codex/history-worker",
      "codex/cli-update-worker", "routing/history/rebuild-worker", "lib/windows-native-principal-worker"]) {
      put(`src/${worker}.ts`, `postMessage(${JSON.stringify(worker)});\n`);
    }
    copyFileSync(repoPath("src", "lib", "worker-embed.ts"), join(root, "src", "lib", "worker-embed.ts"));
    const main = put("src/cli/index.ts", `
      import { spawnWorker } from "../lib/worker-embed";
      import { EMBEDDED_COMPATIBILITY_MANIFEST } from "../generated/compatibility-embedded.gen";
      const guard = setTimeout(() => process.exit(2), 5000);
      const worker = spawnWorker("missing://source-must-not-be-used", "policy-worker");
      worker.onmessage = event => { console.log(event.data, JSON.stringify(EMBEDDED_COMPATIBILITY_MANIFEST)); clearTimeout(guard); worker.terminate(); };
    `);
    const built = build("success");
    expect(built.exitCode, built.stderr.toString().slice(-2000)).toBe(0);
    expect(readFileSync(generated, "utf8")).toBe(original);
    const name = process.platform === "win32" ? "ocx.exe" : "ocx";
    const binary = join(root, "success", name);
    const result = Bun.spawnSync([binary], { cwd: root, timeout: 10000 });
    expect(result.exitCode).toBe(0);
    // The production build must inline the validated compatibility manifest (#9950).
    expect(result.stdout.toString().trim()).toBe('storage/policy-worker {"marker":"embedded-at-build"}');
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(binary)) hash.update(chunk);
    expect(readFileSync(join(root, "success", "SHA256SUMS"), "utf8")).toBe(`${hash.digest("hex")}  ${name}\n`);
    expect(readFileSync(join(root, "success", "gui", "dist", "index.html"), "utf8")).toBe("fixture");

    writeFileSync(main, 'import "./unresolvable-standalone-dependency";');
    expect(build("failure").exitCode).not.toBe(0);
    expect(existsSync(join(root, "failure", "SHA256SUMS"))).toBe(false);
    expect(readFileSync(generated, "utf8")).toBe(original);
  } finally {
    removeTreeWithRetry(root);
  }
}, SPAWN_BUDGET_MS);
