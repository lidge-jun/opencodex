import { win32 } from "node:path";
import { realpathSync } from "node:fs";

/** Exit code and output of the module below when this Node has no registerHooks. */
const NODE_UNSUPPORTED_EXIT = 78;
const NODE_UNSUPPORTED = "ocx-node-unsupported ";
export interface UnsupportedNode { readonly version: string | null }

/**
 * Whether an npm call that was started with the arguments below ended because its Node is too old. npm did
 * not run then. An exit code alone says nothing, because npm can end with any.
 */
export function npmNodeUnsupported(exitCode: number | null, stdout: string): UnsupportedNode | null {
  if (exitCode !== NODE_UNSUPPORTED_EXIT || !stdout.startsWith(NODE_UNSUPPORTED)) return null;
  const version = stdout.slice(NODE_UNSUPPORTED.length).trim();
  return { version: /^v\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ? version : null };
}

/** Node before 18.18 does not know --import and ends with 9 before the module runs. What it says to --version proves it. */
export const mayLackImportOption = (exitCode: number | null, stdout: string): boolean => exitCode === 9 && !stdout;
export function nodeWithoutImportOption(version: string): UnsupportedNode | null {
  const [text, major, minor] = /^v(\d{1,4})\.(\d{1,4})\.\d{1,4}$/.exec(version.trim()) ?? [];
  return text && (Number(major) < 18 || (Number(major) === 18 && Number(minor) < 18)) ? { version: text } : null;
}

/** Synchronous Node hooks cover both CommonJS and ESM, including the entrypoint.
 * Missing hook support fails before npm executes, and says so (npmNodeUnsupported). No fallback to ancestor/global
 * module trees is allowed, even if an absent lookup directory appears later.
 * The hook is an argv-bound data module, never a writable preload on disk.
 */
export function windowsNpmExecutionArgs(npmCli: string, args: readonly string[]): string[] {
  const root = realpathSync.native(win32.dirname(win32.dirname(npmCli)));
  const source = [
    'import * as nodeModule from "node:module";',
    'import {writeSync} from "node:fs";',
    'import {fileURLToPath} from "node:url";',
    'import {win32} from "node:path";',
    `const root=${JSON.stringify(root)};`,
    `if(typeof nodeModule.registerHooks!=="function"){writeSync(1,"${NODE_UNSUPPORTED}"+process.version);process.exit(${NODE_UNSUPPORTED_EXIT});}`,
    'nodeModule.registerHooks({resolve(specifier,context,nextResolve){',
    'const resolved=nextResolve(specifier,context);',
    'if(resolved.url.startsWith("node:"))return resolved;',
    'if(!resolved.url.startsWith("file:"))throw new Error("npm_module_outside_execution_tree");',
    'const relative=win32.relative(root,fileURLToPath(resolved.url));',
    'if(win32.isAbsolute(relative)||relative.split(win32.sep)[0]==="..")throw new Error("npm_module_outside_execution_tree");',
    'return resolved;}});',
  ].join("\n");
  return ["--no-global-search-paths", "--import", `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`, npmCli, ...args];
}
