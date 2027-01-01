import { lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const helperEntry = join(import.meta.dir, "app-server.ts");
const marker = ".opencodex-orca";
const owner = "opencodex-orca-v1\n";
const executable = "codex.exe";

async function buildHelper(outfile: string) {
  // Use this installation's Bun. No cross-target download, install script,
  // PATH lookup or project-specific .env/bunfig when Orca runs the helper.
  const result = await Bun.build({
    entrypoints: [helperEntry], target: "bun", env: "disable",
    compile: {
      outfile, executablePath: process.execPath, windows: { hideConsole: true },
      autoloadDotenv: false, autoloadBunfig: false, autoloadTsconfig: false, autoloadPackageJson: false,
    },
  });
  if (!result.success) throw new Error("Could not prepare the Orca launcher");
}

// This directory precedes PATH for the entire Orca process. It must be ours
// and must not introduce any other commands into the desktop environment.
function managed(dir: string) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  const stamp = join(dir, marker);
  if (stat.isDirectory() && readdirSync(dir).every(name => name === executable || name === marker)) {
    const file = lstatSync(stamp, { throwIfNoEntry: false });
    const exe = lstatSync(join(dir, executable), { throwIfNoEntry: false });
    if (file?.isFile() && file.size === owner.length && readFileSync(stamp, "utf8") === owner
      && (!exe || exe.isFile())) return true;
  }
  throw new Error("Unexpected Orca launcher directory");
}

/** Only an explicit Launch may prepare a helper. Never execute a cached build on faith. */
export async function prepareOrcaHelper(home: string, build = buildHelper): Promise<string> {
  const dir = join(home, "orca-launcher");
  if (dir.includes(";")) throw new Error("Invalid Orca launcher directory");
  const replace = managed(dir);
  const stage = mkdtempSync(join(home, ".orca-build-"));
  const temp = join(stage, executable);
  let publishedDir = false;
  try {
    await build(temp);
    if (!lstatSync(temp).isFile() || managed(dir) !== replace) throw new Error("Orca launcher directory changed");
    if (replace) {
      renameSync(temp, join(dir, executable));
    } else {
      writeFileSync(join(stage, marker), owner, { flag: "wx", mode: 0o600 });
      renameSync(stage, dir);
      publishedDir = true;
    }
    return dir;
  } finally {
    if (!publishedDir) {
      rmSync(temp, { force: true });
      rmSync(join(stage, marker), { force: true });
      rmdirSync(stage);
    }
  }
}
