import { win32 } from "node:path";
import { realpathSync } from "node:fs";

/** Exit code of the module below when this Node has no registerHooks. */
const NODE_UNSUPPORTED_EXIT = 78;
/** Node's own exit code for an option it does not know. Before 18.18 that is --import. */
const NODE_BAD_OPTION_EXIT = 9;
const NODE_UNSUPPORTED = "ocx-node-unsupported ";

/**
 * Whether an npm call that was started with the arguments below ended because its Node is too old. npm did
 * not run then. The version is what that Node said about itself, or null if it could not even do that.
 * Pass null as the output where it was not kept, as for the installer: then the exit code alone decides.
 */
export function npmNodeUnsupported(exitCode: number | null, stdout: string | null): { readonly version: string | null } | null {
  if (exitCode === NODE_BAD_OPTION_EXIT && !stdout) return { version: null };
  if (stdout === null) return exitCode === NODE_UNSUPPORTED_EXIT ? { version: null } : null;
  const version = exitCode === NODE_UNSUPPORTED_EXIT && stdout.startsWith(NODE_UNSUPPORTED) ? stdout.slice(NODE_UNSUPPORTED.length).trim() : null;
  return version === null ? null : { version: /^v\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ? version : null };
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
    // npm must not end with a code that means an old Node here.
    `process.on("exit",code=>{if(code===${NODE_UNSUPPORTED_EXIT}||code===${NODE_BAD_OPTION_EXIT})process.exitCode=1;});`,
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
