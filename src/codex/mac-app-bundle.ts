import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";

interface MacCodexAppDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Canonicalizer; the exec boundary injects its own so both classify identically. */
  realpath?: (path: string) => string | null;
}

/** Conventional Codex desktop bundles, ordered system before user. */
export function macCodexAppBundles(deps: MacCodexAppDeps): string[] {
  const env = deps.env ?? process.env;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return ["/Applications/ChatGPT.app", "/Applications/Codex.app", posix.join(home, "Applications/ChatGPT.app"), posix.join(home, "Applications/Codex.app")];
}

export function localDesktopCliManifests(deps: MacCodexAppDeps): string[] {
  if ((deps.platform ?? process.platform) !== "darwin" || (deps.env ?? process.env).OPENCODEX_HOME) return [];
  return macCodexAppBundles(deps).map(bundle => posix.resolve(bundle, "Contents/Resources/codex-cli/codex-package.json"));
}

export function macCodexAppCommands(deps: MacCodexAppDeps): string[] {
  return macCodexAppBundles(deps).flatMap(bundle => [
    bundle + "/Contents/Resources/codex-cli/bin/codex", bundle + "/Contents/Resources/codex",
  ]);
}

export function realpathOrNull(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

/**
 * A known app name only routes to verification; it never grants trust. Inspect both the
 * lexical and canonical ancestors so relocated bundles and CLI symlinks cannot skip the
 * gate. Keep conventional-root aliases even when their canonical root has another name.
 */
export function macCodexAppBundleFor(command: string, deps: MacCodexAppDeps): string | undefined {
  if ((deps.platform ?? process.platform) !== "darwin" || !posix.isAbsolute(command)) return undefined;
  const realpath = deps.realpath ?? realpathOrNull;
  const forms = [posix.normalize(command), realpath(command)].filter((form): form is string => Boolean(form));
  for (const form of forms) {
    const match = /^(.*?\/(?:ChatGPT|Codex)\.app)(?:\/|$)/i.exec(form);
    if (match) return match[1];
  }
  return macCodexAppBundles(deps).find(bundle => {
    const roots = [posix.normalize(bundle), realpath(bundle)].filter((root): root is string => Boolean(root));
    return forms.some(form => roots.some(root => form.startsWith(root + "/")));
  });
}
