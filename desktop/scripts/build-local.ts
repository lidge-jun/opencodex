#!/usr/bin/env bun
/**
 * Unsigned local desktop bundle build.
 *
 * Disables updater artifacts for this invocation only so local builds succeed without
 * `TAURI_SIGNING_PRIVATE_KEY` while leaving `tauri.conf.json` unchanged for releases.
 * Builds each host bundle format in its own invocation and retries failures once with `--verbose`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = dirname(dirname(fileURLToPath(import.meta.url)));

/** Bundle targets per host platform that carry no updater archive. */
const LOCAL_BUNDLES: Record<string, readonly string[]> = {
  darwin: ["app", "dmg"],
  win32: ["msi", "nsis"],
  linux: ["appimage", "deb"],
};

/** Config override merged over `tauri.conf.json` for local unsigned builds only. */
function localConfig(platform: string): string {
  return JSON.stringify({ bundle: {
    createUpdaterArtifacts: false,
    // Sign nested executables and the bundle even without a Developer ID. Leaving
    // their old linker signatures in place creates an app that macOS kills at launch.
    ...(platform === "darwin" ? { macOS: { signingIdentity: "-" } } : {}),
  } });
}

export interface SpawnResult {
  status: number | null;
  error?: Error;
}

export interface ArtifactEntry {
  path: string;
  mtimeMs: number;
}

export interface BuildLocalDeps {
  spawn(args: string[]): SpawnResult;
  log(line: string): void;
  error(line: string): void;
  listArtifacts(): ArtifactEntry[];
  argv: string[];
  platform: string;
}

export interface FormatAttempt {
  format: string;
  status: number;
}

export function summarizeAttempts(attempts: FormatAttempt[]): { exitCode: number; lines: string[] } {
  const lines = attempts.map(
    attempt => `[build:local] ${attempt.format}: ${attempt.status === 0 ? "ok" : `FAILED (exit ${attempt.status})`}`,
  );
  return { exitCode: attempts.every(attempt => attempt.status === 0) ? 0 : 1, lines };
}

export function runBuildLocal(deps: BuildLocalDeps): number {
  const bundles = LOCAL_BUNDLES[deps.platform];
  if (!bundles) {
    deps.error(`[build:local] unsupported host platform: ${deps.platform}`);
    return 1;
  }
  // Snapshot existing artifacts so stale outputs from prior runs are not reported as newly built.
  const baseline = new Map(deps.listArtifacts().map(entry => [entry.path, entry.mtimeMs]));
  const attempts: FormatAttempt[] = [];
  for (const format of bundles) {
    const args = ["tauri", "build", "--ci", "--bundles", format, "--config", localConfig(deps.platform), ...deps.argv];
    const first = deps.spawn(args);
    let status = first.status ?? 1;
    if (first.error) {
      deps.error(`[build:local] could not start tauri: ${first.error.message}`);
      status = 1;
    } else if (status !== 0) {
      // Retry with --verbose for diagnostics only; keep the original failure status.
      deps.error(`[build:local] ${format} failed; rerunning with --verbose for the bundler's diagnostics`);
      const retry = deps.spawn(["tauri", "--verbose", "build", "--ci", "--bundles", format, "--config", localConfig(deps.platform), ...deps.argv]);
      if (retry.error) deps.error(`[build:local] could not start tauri: ${retry.error.message}`);
    }
    attempts.push({ format, status });
  }
  const produced = deps.listArtifacts().filter(
    entry => !baseline.has(entry.path) || baseline.get(entry.path) !== entry.mtimeMs,
  );
  for (const entry of produced) deps.log(`[build:local] ${entry.path}`);
  const summary = summarizeAttempts(attempts);
  for (const line of summary.lines) deps.log(line);
  if (summary.exitCode === 0) {
    deps.log("[build:local] updater artifacts skipped; release signing is unchanged.");
  }
  return summary.exitCode;
}

function main(): void {
  const status = runBuildLocal({
    spawn: args => spawnSync("bunx", args, { cwd: desktopDir, stdio: "inherit" }),
    log: line => console.log(line),
    error: line => console.error(line),
    listArtifacts: () => {
      const bundleRoot = join(desktopDir, "src-tauri", "target", "release", "bundle");
      const artifacts: ArtifactEntry[] = [];
      for (const dir of ["macos", "dmg", "msi", "nsis", "appimage", "deb"]) {
        const directory = join(bundleRoot, dir);
        if (!existsSync(directory)) continue;
        for (const name of readdirSync(directory)) {
          if (/\.(app|dmg|msi|exe|AppImage|deb)$/i.test(name)) {
            const full = join(directory, name);
            artifacts.push({ path: full, mtimeMs: statSync(full).mtimeMs });
          }
        }
      }
      return artifacts;
    },
    argv: process.argv.slice(2),
    platform: process.platform,
  });
  process.exit(status);
}

if (import.meta.main) {
  main();
}
