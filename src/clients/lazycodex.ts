// Detection of Codex-based omo (LazyCodex), the variant that reads Codex role files and
// `"[codex]".agents.<role>.model` in `~/.omo/omo.jsonc`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const LAZYCODEX_PLUGIN_ID = "omo@sisyphuslabs";

const INSTALL_MARKERS = [join(".codex-plugin", "plugin.json"), "lazycodex-install.json"];

export interface LazyCodexDetection {
  readonly detected: boolean;
  readonly pluginEnabled: boolean;
  readonly pluginInstalled: boolean;
}

function pluginEnabled(codexHome: string): boolean {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(readFileSync(join(codexHome, "config.toml"), "utf8"));
  } catch {
    return false;
  }
  const plugins = (parsed as { plugins?: Record<string, { enabled?: unknown } | undefined> } | null)?.plugins;
  return plugins?.[LAZYCODEX_PLUGIN_ID]?.enabled === true;
}

function pluginInstalled(codexHome: string): boolean {
  const root = join(codexHome, "plugins", "cache", "sisyphuslabs", "omo");
  try {
    return readdirSync(root, { withFileTypes: true })
      .some(entry => entry.isDirectory() && INSTALL_MARKERS.some(marker => existsSync(join(root, entry.name, marker))));
  } catch {
    return false;
  }
}

export function detectLazyCodex(codexHome: string): LazyCodexDetection {
  const enabled = pluginEnabled(codexHome);
  const installed = pluginInstalled(codexHome);
  return { detected: enabled && installed, pluginEnabled: enabled, pluginInstalled: installed };
}
