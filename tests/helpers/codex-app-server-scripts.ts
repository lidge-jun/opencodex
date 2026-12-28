import { afterEach, spyOn } from "bun:test";
import { resolve } from "node:path";
import { defaultAgyAcpSpawn } from "../../src/adapters/agy-acp/process";
import { CodexAppServerClient } from "../../src/adapters/codex-app-server/client";

// Windows cannot spawn the fixture's #!/usr/bin/env bun script as a native executable.
// Supply the interpreter only for the exact test paths. Keep the real client, process,
// workspace, environment, argument list, pipes and shutdown path under test.
export function useAppServerScripts(): (script: string) => string {
  if (process.platform !== "win32") return script => script;
  const scripts = new Set<string>();
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
    scripts.clear();
  });
  return script => {
    scripts.add(resolve(script));
    if (!restore) {
      const spawn = CodexAppServerClient.spawn.bind(CodexAppServerClient);
      const hook = spyOn(CodexAppServerClient, "spawn").mockImplementation(options => {
        if (options.spawn || !scripts.has(options.binary)) return spawn(options);
        return spawn({
          ...options,
          spawn: (file, args, childOptions) => defaultAgyAcpSpawn(process.execPath, [file, ...args], childOptions),
        });
      });
      restore = () => hook.mockRestore();
    }
    return script;
  };
}
