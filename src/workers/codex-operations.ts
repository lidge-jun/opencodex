import { join } from "node:path";
import { AgentRoleModelError, planCodexAgentRoleModel, roleFile } from "../codex/agent-role-models";
import { performCodexRestart } from "../codex/app-server-restart-service";
import { ConfigWriteContentChanged, ConfigWriteLockRefusal } from "../codex/config-write-lock";
import { restartCodexDesktopAppAsync } from "../codex/desktop-app-restart";
import { injectCodexConfig, restoreNativeCodexAsync } from "../codex/inject";
import { CodexPartialWriteError, CodexWriteConflictError } from "../codex/inject-coordination";
import { CODEX_CONFIG_PATH } from "../codex/paths";
import {
  recoverPromptJournal,
  selectBaseVariant,
  setToggle,
  writeBaseVariant,
  writeCustomLayers,
  type Paths as PromptPaths,
  type WriteResult as PromptWriteResult,
} from "../codex/prompt-layers";
import { listCodexAgentRoles } from "../codex/subagent-model-fallback";
import { atomicWriteFileNoFollowUnclaimed, syncParentDirectory } from "../config/atomic-write";
import { clientWriteRefusal } from "../features/kill-switches";
import { stripGrokConfig } from "../grok/inject";
import { assertIntegrationWriteOwnership } from "../integrations/config-io";
import { IntegrationWriterLockBusyError, withIntegrationWriterLock } from "../integrations/writer-lock";
import {
  errorResponse,
  okResponse,
  parseCodexAppRestartParams,
  parseCodexSettingsApplyParams,
  parseRoutingRestoreParams,
  readPreImage,
  sanitizeWorkerText,
  sha256Hex,
  type CodexSettingsApplyParams,
  type FileEditorResponse,
} from "./file-editor-protocol";

class RoleCasConflictError extends Error {
  constructor(readonly details: Record<string, unknown>, message: string) {
    super(message);
  }
}

export async function handleRoutingRestore(id: string, rawParams: Record<string, unknown>): Promise<FileEditorResponse> {
  const parsed = parseRoutingRestoreParams(rawParams);
  if (!parsed.ok) return errorResponse(id, "INVALID_REQUEST", parsed.message, false);
  const { targets, revalidateDesiredState, removeProviderTable, grokHome } = parsed.value;
  const result: Record<string, unknown> = { targets };
  let earlierMutated = false;

  if (targets.includes("codex")) {
    let codex;
    try {
      codex = await restoreNativeCodexAsync({
        ...(revalidateDesiredState !== undefined ? { revalidateDesiredState } : {}),
        ...(removeProviderTable !== undefined ? { removeProviderTable } : {}),
      });
    } catch (error) {
      if (error instanceof CodexPartialWriteError) {
        return errorResponse(id, "UNCERTAIN_WRITE", error.message, false, {
          outcome: "uncertain",
          unrestored: error.unrestored.map(sanitizeWorkerText),
          ...result,
        });
      }
      if (error instanceof CodexWriteConflictError || error instanceof ConfigWriteLockRefusal) {
        return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", error.message, true, { outcome: "conflict", ...result });
      }
      return errorResponse(id, "UNCERTAIN_WRITE", error instanceof Error ? error.message : String(error), false, {
        outcome: "uncertain",
        ...result,
      });
    }
    const { config, catalog, history } = codex.artifacts;
    const anyChanged = config.changed || catalog.changed || history.changed;
    const anyFailed = config.state === "failed" || catalog.state === "failed" || history.state === "failed";
    earlierMutated = anyChanged;
    result.codex = {
      success: codex.success,
      message: sanitizeWorkerText(codex.message),
      ...(codex.ownershipRefusal ? { ownershipRefusal: codex.ownershipRefusal } : {}),
      ...(codex.historyPreflightRefusal ? { historyPreflightRefusal: sanitizeWorkerText(codex.historyPreflightRefusal) } : {}),
      artifacts: {
        config: { state: config.state, changed: config.changed, action: config.action },
        catalog: { state: catalog.state, changed: catalog.changed },
        history: { state: history.state, changed: history.changed },
      },
    };
    if (!codex.success) {
      if (anyChanged && anyFailed) {
        return errorResponse(id, "UNCERTAIN_WRITE", codex.message, false, { outcome: "uncertain", ...result });
      }
      if (config.retryable || catalog.retryable) {
        return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", codex.message, true, { outcome: "conflict", ...result });
      }
      return errorResponse(id, "REFUSED", codex.message, false, { outcome: "refused", ...result });
    }
  }

  if (targets.includes("grok")) {
    const grok = stripGrokConfig(grokHome ? { grokHome } : {});
    result.grok = { ok: grok.ok, changed: grok.changed, message: sanitizeWorkerText(grok.message) };
    if (!grok.ok) {
      if (earlierMutated) {
        return errorResponse(id, "UNCERTAIN_WRITE", grok.message, false, { outcome: "uncertain", ...result });
      }
      if (grok.retryable || grok.skippedReason === "locked") {
        return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", grok.message, true, { outcome: "conflict", ...result });
      }
      return errorResponse(id, "REFUSED", grok.message, false, { outcome: "refused", ...result });
    }
  }

  return okResponse(id, { outcome: "restored", ...result });
}

export async function handleCodexAppRestart(
  id: string,
  rawParams: Record<string, unknown>,
  deps: { performRestart?: typeof performCodexRestart } = {},
): Promise<FileEditorResponse> {
  const parsed = parseCodexAppRestartParams(rawParams);
  if (!parsed.ok) return errorResponse(id, "INVALID_REQUEST", parsed.message, false);
  if (parsed.value.mode === "desktop-app") {
    const outcome = await restartCodexDesktopAppAsync({ allowHandoff: false });
    return okResponse(id, {
      mode: "desktop-app",
      attempted: outcome.attempted,
      stopped: outcome.stopped,
      surviving: outcome.surviving,
      relaunch: outcome.relaunch,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    });
  }
  const performRestart = deps.performRestart ?? performCodexRestart;
  const outcome = await performRestart(
    {},
    parsed.value.port !== undefined ? { port: parsed.value.port } : undefined,
  );
  return okResponse(id, { mode: "full", ...outcome });
}

function mapPromptWriteResult(id: string, result: PromptWriteResult): FileEditorResponse {
  if (result.ok) {
    return okResponse(id, {
      target: "prompt-layers",
      outcome: result.changed ? "applied" : "unchanged",
      changed: result.changed,
      revision: result.snapshot.revision,
    });
  }
  if (result.error === "stale_revision" || result.error === "import_body_changed" || result.error === "locked") {
    return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", result.detail ?? result.error, true, { outcome: "conflict", error: result.error });
  }
  if (result.error === "recovery_required" || result.error === "write_superseded") {
    return errorResponse(id, "UNCERTAIN_WRITE", result.detail ?? result.error, false, { outcome: "uncertain", error: result.error });
  }
  return errorResponse(id, "REFUSED", result.detail ?? result.error, false, { outcome: "refused", error: result.error });
}

function applyPromptLayers(id: string, params: Extract<CodexSettingsApplyParams, { target: "prompt-layers" }>): FileEditorResponse {
  const opts: PromptPaths | undefined = params.codexHome
    ? {
      configPath: join(params.codexHome, "config.toml"),
      storePath: join(params.codexHome, "opencodex-prompt.json"),
      baseVariantDir: join(params.codexHome, "opencodex-prompt-base"),
    }
    : undefined;
  if (params.action === "recover") return mapPromptWriteResult(id, recoverPromptJournal(opts));
  const revision = params.revision ?? "";
  if (params.action === "set-toggle") {
    if (!params.toggleId || params.enabled === undefined) return errorResponse(id, "INVALID_REQUEST", "set-toggle requires toggleId and enabled", false);
    return mapPromptWriteResult(id, setToggle(params.toggleId, params.enabled, revision, opts));
  }
  if (params.action === "select-base") {
    if (!params.selection) return errorResponse(id, "INVALID_REQUEST", "select-base requires selection", false);
    return mapPromptWriteResult(id, selectBaseVariant(params.selection, revision, opts));
  }
  if (params.action === "write-base") {
    if (!params.title || typeof params.body !== "string") return errorResponse(id, "INVALID_REQUEST", "write-base requires title and body", false);
    return mapPromptWriteResult(id, writeBaseVariant({ id: params.variantId ?? null, title: params.title, body: params.body }, revision, opts));
  }
  if (!params.layers) return errorResponse(id, "INVALID_REQUEST", "write-custom-layers requires layers array", false);
  return mapPromptWriteResult(id, writeCustomLayers(params.layers, revision, opts));
}

async function applyRoleModel(id: string, params: Extract<CodexSettingsApplyParams, { target: "role-model" }>): Promise<FileEditorResponse> {
  const off = clientWriteRefusal();
  if (off) return errorResponse(id, "REFUSED", off, false, { outcome: "refused", reason: "client_writers_disabled" });
  const knownRoles = listCodexAgentRoles(params.codexHome);
  if (!knownRoles.includes(params.role)) {
    return errorResponse(id, "REFUSED", `no Codex agent role named ${JSON.stringify(params.role)}`, false, {
      outcome: "refused",
      code: "unknown_role",
    });
  }
  const targetPath = roleFile(params.role, params.codexHome);
  try {
    return await withIntegrationWriterLock(targetPath, "file-editor-worker:role-model", async () => {
      const planned = planCodexAgentRoleModel(params.role, params.model, params.codexHome, params.effort);
      const beforeSha = sha256Hex(planned.before);
      if (params.expectedPreImageSha256 !== undefined && beforeSha !== params.expectedPreImageSha256) {
        return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", "role file changed before apply", true, {
          outcome: "conflict",
          expectedPreImageSha256: params.expectedPreImageSha256,
          actualPreImageSha256: beforeSha,
        });
      }
      if (planned.after === planned.before) {
        return okResponse(id, { target: "role-model", role: params.role, outcome: "unchanged", changed: false, postImageSha256: beforeSha });
      }
      assertIntegrationWriteOwnership(planned.path);
      atomicWriteFileNoFollowUnclaimed(planned.path, planned.after, {
        syncBeforeRename: true,
        validateBeforeRename: path => {
          const current = readPreImage(path);
          if (!current.ok) throw new AgentRoleModelError("unsafe_target", current.message);
          if (!current.snapshot.existed || current.snapshot.sha256 !== beforeSha) {
            throw new RoleCasConflictError(
              { outcome: "conflict", expectedPreImageSha256: beforeSha, actualPreImageSha256: current.snapshot.sha256 },
              "role file changed during apply",
            );
          }
        },
      });
      syncParentDirectory(planned.path);
      return okResponse(id, {
        target: "role-model",
        role: params.role,
        outcome: "applied",
        changed: true,
        postImageSha256: sha256Hex(planned.after),
      });
    });
  } catch (error) {
    if (error instanceof RoleCasConflictError) {
      return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", error.message, true, error.details);
    }
    if (error instanceof IntegrationWriterLockBusyError) {
      return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", "role file writer lock is busy", true, { outcome: "conflict" });
    }
    if (error instanceof AgentRoleModelError) {
      return errorResponse(id, "REFUSED", error.message, false, { outcome: "refused", code: error.code });
    }
    return errorResponse(id, "UNCERTAIN_WRITE", error instanceof Error ? error.message : String(error), false, { outcome: "uncertain" });
  }
}

async function applyConfigInject(id: string, params: Extract<CodexSettingsApplyParams, { target: "config-inject" }>): Promise<FileEditorResponse> {
  let casConflict: Record<string, unknown> | null = null;
  const verifyConfigPreImage = (): void => {
    if (params.expectedPreImageSha256 === undefined) return;
    const current = readPreImage(CODEX_CONFIG_PATH);
    if (!current.ok) throw new ConfigWriteContentChanged(CODEX_CONFIG_PATH);
    if (current.snapshot.sha256 !== params.expectedPreImageSha256) {
      casConflict = {
        outcome: "conflict",
        expectedPreImageSha256: params.expectedPreImageSha256,
        actualPreImageSha256: current.snapshot.sha256,
      };
      throw new ConfigWriteContentChanged(CODEX_CONFIG_PATH);
    }
  };
  try {
    const injected = await injectCodexConfig(params.port, undefined, {
      ...(params.validateOnly !== undefined ? { validateOnly: params.validateOnly } : {}),
      ...(params.explicitConnect !== undefined ? { explicitConnect: params.explicitConnect } : {}),
      beforeClientWrite: verifyConfigPreImage,
    });
    if (!injected.success) {
      if (casConflict !== null || injected.retryable === true) {
        return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", injected.message, true, casConflict ?? { outcome: "conflict" });
      }
      return errorResponse(id, "REFUSED", injected.message, false, { outcome: "refused" });
    }
    if (injected.status === "skipped") {
      if (injected.skippedReason === "client-writers") {
        return errorResponse(id, "REFUSED", injected.message, false, { outcome: "refused", skippedReason: injected.skippedReason });
      }
      return okResponse(id, {
        target: "config-inject",
        outcome: "skipped",
        changed: false,
        skippedReason: injected.skippedReason,
        message: sanitizeWorkerText(injected.message),
      });
    }
    const post = readPreImage(CODEX_CONFIG_PATH);
    return okResponse(id, {
      target: "config-inject",
      outcome: params.validateOnly ? "validated" : "applied",
      changed: injected.configChanged === true,
      message: sanitizeWorkerText(injected.message),
      postImageSha256: post.ok ? post.snapshot.sha256 : null,
    });
  } catch (error) {
    if (error instanceof ConfigWriteContentChanged || error instanceof CodexWriteConflictError || error instanceof ConfigWriteLockRefusal) {
      return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", error.message, true, casConflict ?? { outcome: "conflict" });
    }
    if (error instanceof CodexPartialWriteError) {
      return errorResponse(id, "UNCERTAIN_WRITE", error.message, false, {
        outcome: "uncertain",
        unrestored: error.unrestored.map(sanitizeWorkerText),
      });
    }
    return errorResponse(id, "UNCERTAIN_WRITE", error instanceof Error ? error.message : String(error), false, { outcome: "uncertain" });
  }
}

export async function handleCodexSettingsApply(id: string, rawParams: Record<string, unknown>): Promise<FileEditorResponse> {
  const parsed = parseCodexSettingsApplyParams(rawParams);
  if (!parsed.ok) return errorResponse(id, "INVALID_REQUEST", parsed.message, false);
  if (parsed.value.target === "prompt-layers") return applyPromptLayers(id, parsed.value);
  if (parsed.value.target === "role-model") return applyRoleModel(id, parsed.value);
  return applyConfigInject(id, parsed.value);
}
