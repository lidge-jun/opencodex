import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withoutGitRepositoryEnv } from "../git-repository-env";

export function git(root: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd: root, env: withoutGitRepositoryEnv(process.env) });
  if (proc.exitCode !== 0) throw new Error("git " + args[0] + ": " + proc.stderr.toString().trim());
  return proc.stdout.toString();
}

export function isSource(path: string): boolean {
  return /\.[cm]?[jt]sx?$/i.test(path) && path !== "src/adapters/cursor/gen/agent_pb.ts";
}

export function* sources(root: string, dirs: string[], untrackedOnly = false): Generator<[string, string]> {
  const paths = git(root, "ls-files", "-z", "--others", "--exclude-standard",
    ...untrackedOnly ? [] : ["--cached"], "--", ...dirs);
  for (const path of new Set(paths.split("\0"))) {
    if (!isSource(path)) continue;
    const file = join(root, path);
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) yield [path, readFileSync(file, "utf8")];
  }
}
