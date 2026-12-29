/** The rules by which loadConfig() takes config.json, shared with the self-check so that both give one answer. */
import { mergeConfigDefaults } from "./diagnostics";
import {
  sanitizeAgyAcpForLoad,
  sanitizeAliasesForLoad,
  sanitizeAnthropicSidecarInstanceForLoad,
  sanitizeAutoReviewForLoad,
  sanitizeBatchAccessForLoad,
  sanitizeCapabilityDeclarationsForLoad,
  sanitizeCreditPriceForLoad,
  sanitizeModelCostsForLoad,
  sanitizeModelDisplayNamesForLoad,
  sanitizeModelPinsForLoad,
  sanitizeRetryOn429ForLoad,
} from "./load-degrade";
import { newerConfigVersion } from "./newer-version";
import { sanitizeOpenCodeOverridesForLoad } from "./opencode-wire-upgrade";
import { projectRemovedOpenCodeFreeSnapshot } from "./removed-opencode-free-backup";
import { salvageConfigCandidate } from "./salvage";
import { configSchema } from "./schema/config-schema";
import { ignoreUnknownConfigFields } from "./unknown-config-fields";

/** Drop what is wrong by itself, before the schema would refuse the whole document. "file" allows a recovery copy. */
export function repairConfigForLoad(parsed: unknown, { file, warn }: { file?: { path: string; bytes: Uint8Array }; warn?: (message: string) => void } = {}): void {
  ignoreUnknownConfigFields(parsed, warn);
  projectRemovedOpenCodeFreeSnapshot(parsed, file);
  sanitizeOpenCodeOverridesForLoad(parsed, warn);
  sanitizeAliasesForLoad(parsed, warn);
  sanitizeModelPinsForLoad(parsed, warn);
  sanitizeModelDisplayNamesForLoad(parsed, warn);
  sanitizeAutoReviewForLoad(parsed, warn);
  sanitizeRetryOn429ForLoad(parsed, warn);
  sanitizeAnthropicSidecarInstanceForLoad(parsed, warn);
  sanitizeAgyAcpForLoad(parsed, warn);
  sanitizeModelCostsForLoad(parsed, warn);
  sanitizeCreditPriceForLoad(parsed, warn);
  sanitizeBatchAccessForLoad(parsed, warn);
  sanitizeCapabilityDeclarationsForLoad(parsed, warn);
}

/** Whether loadConfig() would serve this text at a start. It writes nothing and says nothing. */
export function configTextLoads(text: string): boolean {
  const warn = () => {};
  try {
    const parsed: unknown = JSON.parse(text.replace(/^﻿/, ""));
    if (newerConfigVersion(parsed)) return false;
    repairConfigForLoad(parsed, { warn });
    if (configSchema.safeParse(parsed).success) return true;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const merged = mergeConfigDefaults(parsed);
    sanitizeAgyAcpForLoad(merged, warn);
    const result = configSchema.safeParse(merged);
    return result.success || salvageConfigCandidate(merged, result.error) !== null;
  } catch { return false; }
}
