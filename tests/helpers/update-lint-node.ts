import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import type { UpdateLintFindings } from "./update-lint-findings";
import { repoPath } from "./repo-root";

/** The Node on PATH. CI must have one: without it the lint would be skipped there and nobody would notice. */
export function nodeForUpdateLint(): string | null {
  const node = Bun.which("node");
  if (!node && process.env.CI) throw new Error("the update lint needs Node where its parser cannot start under Bun");
  return node;
}

/** The same findings, read by Node. The bundle goes in through stdin, so nothing is written to disk. */
export async function updateLintFindingsFromNode(node: string): Promise<UpdateLintFindings> {
  const entry = repoPath("tests/helpers/update-lint-node-entry.ts");
  const built = await Bun.build({
    entrypoints: [entry], target: "node", format: "esm",
    // The helpers look for the repository from their own folder, which a bundle does not have.
    define: { "import.meta.dir": JSON.stringify(dirname(entry)) },
    plugins: [{
      name: "installed-typescript",
      setup(build) {
        build.onResolve({ filter: /^typescript\// }, ({ path }) => ({ path: pathToFileURL(Bun.resolveSync(path, dirname(entry))).href, external: true }));
      },
    }],
  });
  const run = spawnSync(node, ["--input-type=module", "-"], { cwd: repoPath("."), encoding: "utf8", input: await built.outputs[0]!.text(), maxBuffer: 64 * 1024 * 1024, timeout: 50_000 });
  if (run.status !== 0) throw new Error("the update lint failed in Node: " + (run.error?.message ?? run.stderr));
  return JSON.parse(run.stdout) as UpdateLintFindings;
}
