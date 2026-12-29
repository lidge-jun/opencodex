/**
 * The startup selector (src/update/selector.mjs) in a service definition.
 *
 * Its call goes in front of the launch line, which stays as it was: earlier releases recognize an installed service by
 * that text. Only an npm installation gets one, because only npm updates keep a previous version beside the package.
 */
import { join } from "node:path";
import { getConfigDir } from "../config";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { installSelector } from "../update/selector-install.mjs";
import { posixSelectorInvocation } from "../update/selector.mjs";
import { parseBakedListenPort } from "./definition";
import { fitsDefinition, selectorNodePath, selectorPackageRoot } from "./selector-runtime";
import { currentOpenCodexHome, readServiceInstallState } from "./state";

export interface ServiceSelector {
  home: string;
  root: string;
  installedBun: string;
  nodePath?: string;
}

/** What the definition for this entry needs to call the selector, or null for an installation without one. */
export function serviceSelector(entry: { bun: string; cli: string | null }): ServiceSelector | null {
  const root = selectorPackageRoot(entry.cli);
  // A definition without the selector is better than none.
  if (!root || ![root, entry.bun, currentOpenCodexHome()].every(fitsDefinition)) return null;
  const nodePath = selectorNodePath(readServiceInstallState()?.selectorNodePath);
  return { home: currentOpenCodexHome(), root, installedBun: entry.bun, ...(nodePath ? { nodePath } : {}) };
}

/** The launch line of launchd or systemd with the selector in front of it. "launcher": the ocx that line runs, if it runs one. */
export function withStartupSelector(command: string, selector: ServiceSelector | null, options: { log?: string; launcher?: string } = {}): string {
  return selector ? posixSelectorInvocation({ ...selector, ...options, port: parseBakedListenPort(() => command) ?? undefined, existing: command }) : command;
}

/** Copy the selector into the home. Without a copy the service starts as it did before, so a failure is only reported. */
export function publishServiceSelector(selector: ServiceSelector | null): void {
  if (!selector) return;
  try {
    recordOwnedConfigPath(getConfigDir(), join(getConfigDir(), "update", "selector.mjs"));
    installSelector({ home: selector.home });
  } catch (error) {
    console.warn("⚠️  The service cannot repair an interrupted update by itself: "
      + (error instanceof Error ? error.message : String(error)));
  }
}
