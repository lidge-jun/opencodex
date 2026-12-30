import {
  HISTORY_PAGINATED_OPENAI_NEEDS_ROOT_OVERRIDE,
  HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED,
  HISTORY_RELABEL_STANDS_DOWN,
} from "../history-provider";
import { compareCodexVersions } from "../runtime";
import { applyEol, setRootOpenaiBaseUrlForTarget, stripInjectedOpenaiBaseUrl } from "./config-toml";
import type { CodexRoutingTarget } from "./routing-target";

export interface PaginatedOpenaiCompatDecision {
  /** The refusal that survives. `null` only when the preflight raised none. */
  readonly refusal: string | null;
  /** Candidate config bytes, carrying the retained root override when one was written. */
  readonly content: string;
  /** True only when OpenCodex wrote the retained line and must journal it as its own. */
  readonly retainedRootOverride: boolean;
  /** What the caller reports when `refusal` is not the stand-down reason. */
  readonly message: string;
}

function genericRefusal(refusal: string): string {
  return `Codex config injection refused: ${refusal}. `
    + "Existing provider definitions and conversation files were preserved. "
    + "Paginated history requires native-writer coordination; do not run legacy recovery or retry this transition blindly.";
}

/**
 * Named next actions, because "do not retry" is what trapped the reporter. Both are
 * configuration the operator already owns: the loopback listener is what makes the root
 * override usable, and `syncResumeHistory` is the existing opt-out from history remapping.
 */
function admissionTokenRefusal(): string {
  return `Codex config injection refused: ${HISTORY_PAGINATED_OPENAI_NEEDS_ROOT_OVERRIDE}. `
    + "Existing provider definitions and conversation files were preserved. "
    + "This home has conversations tagged openai whose history Codex has already migrated to its paginated "
    + "format, and they cannot be relabeled. Keeping them on this proxy needs a root openai_base_url override, "
    + "which this routing form cannot use: Codex's built-in openai provider carries no x-opencodex-api-key header. "
    + "To complete the transition, either route Codex through the loopback listener "
    + "(unauthenticatedLoopbackListener.enabled, or a loopback hostname) so the override can be retained, "
    + "or set syncResumeHistory to false to accept that those conversations resume against Codex's own OpenAI endpoint.";
}

export const HISTORY_VERSION_UNVERIFIED = "history_paginated_openai_version_unverified";

/** The first Codex that refuses to resume a thread under another provider (codex-cli 0.166.0-alpha). */
export const CODEX_PROVIDER_LOCKED_SINCE = "0.166.0-alpha.0";

/** True when the known Codex refuses to resume a thread under another provider. */
export function codexLocksResumeProvider(codexVersion?: string | null): boolean {
  return Boolean(codexVersion) && compareCodexVersions(codexVersion!, CODEX_PROVIDER_LOCKED_SINCE) >= 0;
}

/**
 * Named next actions for a home where the retained override cannot work any more. Each is a
 * configuration key the operator already owns; none touches the threads.
 */
function providerLockedRefusal(codexVersion: string): string {
  return `Codex config injection refused: ${HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED}. `
    + "Existing provider definitions and conversation files were preserved. "
    + `This home has conversations tagged openai whose history Codex has already migrated to its paginated format, and Codex ${codexVersion} (0.166 or later) resumes a conversation only under the provider it was created with. `
    + "Switching the default provider to opencodex would leave those conversations unable to resume, so nothing was changed. "
    + "To keep them resumable, leave codexDesktopAuthless and codexClientCompaction off. "
    + "To switch anyway and accept that those conversations stay with the openai provider, set syncResumeHistory to false.";
}

export function applyPaginatedOpenaiCompat(
  refusal: string | null,
  target: CodexRoutingTarget,
  content: string,
  eol: "\r\n" | "\n",
  /** Only a confirmed pre-0.166 CLI can use the retained override. */
  codexVersion?: string | null,
): PaginatedOpenaiCompatDecision {
  if (refusal !== HISTORY_PAGINATED_OPENAI_NEEDS_ROOT_OVERRIDE) {
    return { refusal, content, retainedRootOverride: false, message: refusal ? genericRefusal(refusal) : "" };
  }
  if (codexVersion && codexLocksResumeProvider(codexVersion)) {
    return {
      refusal: HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED,
      content,
      retainedRootOverride: false,
      message: providerLockedRefusal(codexVersion),
    };
  }
  if (target.requiresAdmissionToken === true) {
    return { refusal, content, retainedRootOverride: false, message: admissionTokenRefusal() };
  }
  if (!codexVersion) {
    return {
      refusal: HISTORY_VERSION_UNVERIFIED,
      content,
      retainedRootOverride: false,
      message: "Cannot verify the Codex CLI version needed to resume existing conversations. "
        + "Check the selected CLI and retry. Configuration and history were preserved.",
    };
  }
  const written = setRootOpenaiBaseUrlForTarget(stripInjectedOpenaiBaseUrl(applyEol(content, "\n")), target);
  // The relabel still stands down either way: the row stays tagged openai and paginated, and
  // the caller uses this reason to skip the history unit rather than let it start and refuse.
  return {
    refusal: HISTORY_RELABEL_STANDS_DOWN,
    content: written.keptUserBaseUrl ? content : applyEol(written.content, eol),
    retainedRootOverride: !written.keptUserBaseUrl,
    message: "",
  };
}
