import { beginCodexWriteSection, publishCodexConfigIfUnchanged, removeCodexProfileEntry } from "./config-write-section";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { transformManagedAgyTaskMcpServer } from "../../agy-delegation/subagent-bridge";
import { normalizeStructuralWhitespace, rootAssignmentKey, rootSourceLines, sourceAssignment, sourceText } from "../toml-source-lines";
import { ConfigWriteLockRefusal, configWriteLockFailureMessage, withConfigWriteLockHeld, withConfigWriteRecovery } from "../config-write-lock";
import type { LockHandle } from "../config-write-lock";
import {
  REALTIME_WS_BASE_URL_KEY,
  hasInjectedOpenaiBaseUrl,
  preserveAdvisorTableEol,
  rootTomlString,
  stripJournaledOpenaiBaseUrl,
} from "../injected-marker";
import { HISTORY_RELABEL_STANDS_DOWN, preflightCodexHistoryInjection } from "../history-provider";
import {
  journaledAgyTaskMcp,
  journaledInjectedRootValues,
  journaledInjectedRootWebSearch,
  journaledInjectedSubagentDefaults,
  journaledOwnedCatalogBinding,
  journaledReplacedRootWebSearch,
} from "../journal";
import { CODEX_CONFIG_PATH, CODEX_PROFILE_PATH } from "../paths";
import { getCodexHome } from "../paths";
import { readBoundedCodexConfig } from "./bounded-config-reader";
import { codexHomeIsAbsent } from "../codex-home-owner";
import { transformManagedSubagentDefaults, type WrittenSubagentDefaults } from "../subagent-defaults";
import {
  applyEol,
  dominantEol,
  ensureRootWebSearchDisabled,
  removeProfileSection,
  stripInjectedOpenaiBaseUrl,
  stripOpencodexCatalogPath,
  stripRootRoutedModel,
} from "./config-toml";

import { appendOcxProviderTableBlock, extractOcxProviderTableBlock, hasOcxProviderTable, removeOcxSection } from "./provider-table";
export { appendOcxProviderTableBlock, extractOcxProviderTableBlock, hasOcxProviderTable, removeOcxSection } from "./provider-table";

/** The adjacent MCP marker must not be retained as a trailing provider comment. */
export function readOcxProviderTableBlock(): string | null {
  if (!existsSync(CODEX_CONFIG_PATH)) return null;
  const content = applyEol(readFileSync(CODEX_CONFIG_PATH, "utf-8"), "\n");
  return extractOcxProviderTableBlock(transformManagedAgyTaskMcpServer(content, false));
}

/** Re-attach a captured provider table after an exact journal restore. */
export function retainOcxProviderTableOnDisk(block: string, heldConfigWriteLock?: LockHandle): string[] | null {
  // The read, the append, and the rename are one section under the shared
  // write lock; an unlocked read+rename here could discard a concurrent
  // scalar or projection write.
  const locked = withConfigWriteLockHeld(CODEX_CONFIG_PATH, heldConfigWriteLock, held => {
    beginCodexWriteSection(held);
    if (!existsSync(CODEX_CONFIG_PATH)) return null;
    const rawContent = readFileSync(CODEX_CONFIG_PATH, "utf-8");
    const eol = dominantEol(rawContent);
    const content = applyEol(rawContent, "\n");
    const next = appendOcxProviderTableBlock(content, block);
    if (next !== content) {
      publishCodexConfigIfUnchanged(held, "retain", rawContent, preserveAdvisorTableEol(applyEol(next, eol), rawContent));
    }
    return block.replace(/\n+$/, "").split("\n");
  });
  if (!locked.ok) throw new ConfigWriteLockRefusal(locked);
  return locked.value;
}

interface StripOpencodexConfigResult {
  content: string;
  managedDefaultsError: string | null;
}

function hasRootOcxProvider(content: string): boolean {
  const { lines, rootEnd } = rootSourceLines(content);
  return lines.slice(0, rootEnd).some((line, index) => {
    if (!line.structural || rootAssignmentKey(line.text) !== "model_provider") return false;
    const value = sourceAssignment(lines, index, rootEnd)?.value;
    return typeof value === "string" && value.trim() === "opencodex";
  });
}

/**
 * Detailed form used by the on-disk restore path. A damaged ownership marker is
 * ambiguous: keep the associated value, but return the transform error so the
 * caller cannot report a complete restore.
 */
function stripOpencodexConfigResult(
  content: string,
  journaledBaseUrls: readonly string[] = [],
  journaledRealtimeWsBaseUrls: readonly string[] = [],
  journaledRootWebSearch: string | null = null,
  journaledReplacedWebSearch: string | null = null,
  journaledSubagentDefaults: WrittenSubagentDefaults | null = null,
  journaledCatalogBinding: string | null = null,
): StripOpencodexConfigResult {
  let out = content;
  const hadRootOcxProvider =
    hasRootOcxProvider(out);
  const rootBaseUrl = rootTomlString(out, "openai_base_url");
  const hadInjectedBaseUrl = hasInjectedOpenaiBaseUrl(out) || (rootBaseUrl !== null && journaledBaseUrls.includes(rootBaseUrl));
  out = stripInjectedOpenaiBaseUrl(out); // before removeOcxSection — it keys on the marker line too
  // The enabled direction of the web-search transform is also the purge: it drops our pair, drops a
  // marker-less `disabled` the journal proves we wrote, and puts back the operator line we had to
  // remove for as long as the switch was off. Nothing of ours is written here.
  out = ensureRootWebSearchDisabled(out, false, {
    injectedValue: journaledRootWebSearch,
    replacedUserLine: journaledReplacedWebSearch,
  }).content;
  for (const url of journaledBaseUrls) out = stripJournaledOpenaiBaseUrl(out, url, null);
  for (const url of journaledRealtimeWsBaseUrls) out = stripJournaledOpenaiBaseUrl(out, null, url);
  if (hasOcxProviderTable(out)) {
    out = removeOcxSection(out);
  }
  out = removeProfileSection(out);
  // Regex (not exact-string) removal so compact `model_provider="opencodex"` is stripped too —
  // must match the detection regex above, or a detected line could survive un-removed.
  const routingSource = rootSourceLines(out);
  const providerLines = new Set<number>();
  routingSource.lines.forEach((line, index) => {
    if (!line.structural || rootAssignmentKey(line.text) !== "model_provider") return;
    const assignment = sourceAssignment(routingSource.lines, index);
    if (!assignment || typeof assignment.value !== "string" || assignment.value.trim() !== "opencodex") return;
    for (let at = index; at < assignment.end; at++) providerLines.add(at);
  });
  out = routingSource.bom + sourceText(routingSource.lines.filter((_, index) => !providerLines.has(index)));
  // Routed root model ids (`model = "provider/slug"`) only make sense while the proxy serves
  // them — strip on both the legacy re-tag form and the Design B injected-base-url form.
  if (hadRootOcxProvider || hadInjectedBaseUrl) out = stripRootRoutedModel(out);
  // A marked value the user edited after injection is theirs (#7425) and survives restore.
  const managedDefaults = transformManagedSubagentDefaults(out, null, journaledSubagentDefaults);
  if (managedDefaults.ok) out = managedDefaults.content;
  out = stripOpencodexCatalogPath(out, { journaledPath: journaledCatalogBinding });
  return {
    content: normalizeStructuralWhitespace(out),
    managedDefaultsError: !managedDefaults.ok ? managedDefaults.error : null,
  };
}

/** Strip managed MCP before the preceding provider or profile can consume its marker. */
export function stripOpencodexConfig(content: string): string {
  return stripOpencodexConfigResult(transformManagedAgyTaskMcpServer(content, false)).content;
}

function hasOpencodexRouting(content: string): boolean {
  return (
    hasOcxProviderTable(content) ||
    hasRootOcxProvider(content) ||
    hasInjectedOpenaiBaseUrl(content)
  );
}

/** What the caller already decided about conversation history before calling. */
export type RemoveCodexConfigHistoryDisposition =
  | "refuse-on-any"
  | "stand-down-retain"
  | "stand-down-remove";

export interface RemoveCodexConfigOptions {
  preserveProfile?: boolean;
  historyDisposition?: RemoveCodexConfigHistoryDisposition;
  heldConfigWriteLock?: LockHandle;
}

export interface RemoveCodexConfigResult {
  retryable?: boolean;
  success: boolean;
  message: string;
  /** The exact lines left on disk when the disposition was `stand-down-retain`. */
  retainedProviderTable?: string[];
}

const KEPT_PROFILE = {
  removed: "",
  not_generated: " Kept opencodex.config.toml because it holds content OpenCodex did not generate. Delete it yourself if you no longer need it.",
  changed: " Kept opencodex.config.toml because it changed during the restore. Delete it yourself if you no longer need it.",
};

export function removeCodexConfig(
  options: RemoveCodexConfigOptions = {},
): RemoveCodexConfigResult {
  if (codexHomeIsAbsent(getCodexHome())) return {
    success: true,
    message: `Codex config not found; no native restore was needed${options.preserveProfile ? "." : ", and the opencodex profile was removed if present."}`,
  };
  const historyDisposition = options.historyDisposition ?? "refuse-on-any";
  const historyError = preflightCodexHistoryInjection(false, false);
  if (historyError && !(historyDisposition !== "refuse-on-any" && historyError === HISTORY_RELABEL_STANDS_DOWN)) {
    return { success: false, message: `Codex configuration preserved: ${historyError}. Native writer coordination is required.` };
  }
  const locked = withConfigWriteLockHeld(CODEX_CONFIG_PATH, options.heldConfigWriteLock, held => {
  beginCodexWriteSection(held);
  // No journal says whose the profile is, so its content decides (profile-ownership.ts).
  let profile: string | null = null;
  let keptProfile = "";
  const removeProfile = () => {
    if (!options.preserveProfile && existsSync(CODEX_PROFILE_PATH)) keptProfile = KEPT_PROFILE[removeCodexProfileEntry(held, profile)];
  };
  if (!options.preserveProfile) {
    try {
      if (lstatSync(CODEX_PROFILE_PATH).isSymbolicLink()) {
        return { success: false, message: "Codex profile is a symbolic link; configuration and recovery evidence were preserved." };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Asked before config.toml changes, so a refusal leaves both as they are.
    try { profile = readBoundedCodexConfig(CODEX_PROFILE_PATH); }
    catch {
      return { success: false, message: "Codex profile opencodex.config.toml could not be read safely, so OpenCodex cannot tell whether it generated it. Configuration and recovery evidence were preserved. Move that file away and retry." };
    }
  }
  if (!existsSync(CODEX_CONFIG_PATH)) {
    removeProfile();
    return {
      success: true,
      message: `Codex config not found; no native restore was needed${options.preserveProfile || keptProfile ? "." : ", and the opencodex profile was removed if present."}${keptProfile}`,
    };
  }
  const preimage = readFileSync(CODEX_CONFIG_PATH);
  return withConfigWriteRecovery(CODEX_CONFIG_PATH, held, () => {
  const rawContent = preimage.toString("utf-8");
  // Same EOL boundary as inject: strip in LF space, write back in the file's own ending.
  // The unchanged fast path compares in LF space so an untouched file is never rewritten.
  const eol = dominantEol(rawContent);
  const content = applyEol(rawContent, "\n");
  const { had, stripped, retainedBlock, finalContent } = planCodexConfigRemoval(content, historyDisposition);
  if (had || finalContent !== content) {
    publishCodexConfigIfUnchanged(held, "remove", rawContent, preserveAdvisorTableEol(applyEol(finalContent, eol), rawContent));
  }
  removeProfile();
  const retainedNote = retainedBlock === null
    ? ""
    : " Kept [model_providers.opencodex] so conversations already tagged opencodex still open;"
      + " remove it with 'ocx restore --remove-codex-provider-table' (those conversations stop opening).";
  const removedMessage = had
    ? `Removed opencodex routing from Codex config${options.preserveProfile || keptProfile ? "." : " + profile."}${retainedNote}${keptProfile}`
    : `opencodex not present in Codex config.${keptProfile}`;
  if (stripped.managedDefaultsError) {
    const routingMessage = had
      ? removedMessage
      : `No opencodex routing was present in Codex config.${keptProfile}`;
    return {
      success: false,
      message:
        `${routingMessage} Native Codex sub-agent defaults could not be safely removed: ${stripped.managedDefaultsError}. ` +
        "The ambiguous marker and adjacent value were preserved; inspect $CODEX_HOME/config.toml before using native Codex.",
    };
  }
  return {
    success: true,
    message: removedMessage,
    ...(retainedBlock === null ? {} : { retainedProviderTable: retainedBlock.replace(/\n+$/, "").split("\n") }),
  };
  }, { preimage, requireMatchingPreimage: true });
  });
  if (!locked.ok) return { success: false, retryable: locked.error === "locked", message: configWriteLockFailureMessage(locked) };
  return locked.value;
}

interface CodexConfigRemovalPlan {
  had: boolean;
  stripped: StripOpencodexConfigResult;
  retainedBlock: string | null;
  finalContent: string;
}

function planCodexConfigRemoval(
  content: string,
  historyDisposition: RemoveCodexConfigHistoryDisposition,
): CodexConfigRemovalPlan {
  // Read the recorded injection once: the strip below consumes it, and so does the
  // ownership verdict, which must agree with what was actually removed.
  const journaledBaseUrls = journaledInjectedRootValues("openai_base_url");
  const journaledRealtimeWsBaseUrls = journaledInjectedRootValues(REALTIME_WS_BASE_URL_KEY);
  const journaledRootWebSearch = journaledInjectedRootWebSearch();
  const journaledReplaced = journaledReplacedRootWebSearch();
  const ownedRoot = (key: string, owned: readonly string[]) => {
    const value = rootTomlString(content, key);
    return value !== null && owned.includes(value);
  };
  // Both removal and retention need the provider span without the next table's marker.
  const withoutAgy = transformManagedAgyTaskMcpServer(content, false, journaledAgyTaskMcp(true));
  const had = withoutAgy !== content || hasOpencodexRouting(content)
    || ownedRoot("openai_base_url", journaledBaseUrls)
    || ownedRoot(REALTIME_WS_BASE_URL_KEY, journaledRealtimeWsBaseUrls);
  const stripped = stripOpencodexConfigResult(
    withoutAgy,
    journaledBaseUrls,
    journaledRealtimeWsBaseUrls,
    journaledRootWebSearch,
    journaledReplaced,
    journaledInjectedSubagentDefaults(),
    journaledOwnedCatalogBinding(),
  );
  // Captured from the pre-strip bytes: the strip is what removes the table, so reading it
  // afterwards would find nothing.
  const retainedBlock = historyDisposition === "stand-down-retain"
    ? extractOcxProviderTableBlock(withoutAgy)
    : null;
  const finalContent = retainedBlock === null
    ? stripped.content
    : appendOcxProviderTableBlock(stripped.content, retainedBlock);
  return { had, stripped, retainedBlock, finalContent };
}

export function previewRemovedCodexConfig(
  rawContent: string,
  historyDisposition: RemoveCodexConfigHistoryDisposition,
): { content: string; managedDefaultsError: string | null } {
  const eol = dominantEol(rawContent);
  const content = applyEol(rawContent, "\n");
  const plan = planCodexConfigRemoval(content, historyDisposition);
  const published = plan.had || plan.finalContent !== content;
  return {
    content: published ? preserveAdvisorTableEol(applyEol(plan.finalContent, eol), rawContent) : rawContent,
    managedDefaultsError: plan.stripped.managedDefaultsError,
  };
}
