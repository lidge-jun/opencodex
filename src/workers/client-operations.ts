import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { atomicWriteFileNoFollowUnclaimed, syncParentDirectory } from "../config/atomic-write";
import { getDefaultConfig } from "../config/proxy-env";
import { clientWriteRefusal } from "../features/kill-switches";
import { createClineIO } from "../integrations/cline-io";
import { clientFileIO } from "../integrations/client-file-io";
import { assertIntegrationWriteOwnership, defaultIntegrationIO, loadTarget, targetFailureMessage } from "../integrations/config-io";
import { observeIntegration, previewIntegration, type IntegrationPlanOperation, type IntegrationWriteInput } from "../integrations/mutation-plan";
import { createIntegrationStateStore } from "../integrations/store";
import {
  applyIntegrationCoordinated,
  disableIntegrationCoordinated,
  overwriteIntegrationCoordinated,
  restoreIntegrationCoordinated,
  type CoordinatedIntegrationOptions,
  type WriteOutcome,
} from "../integrations/writer";
import { IntegrationWriterLockBusyError, withIntegrationWriterLock } from "../integrations/writer-lock";
import type { OcxConfig } from "../types";
import {
  MAX_PREIMAGE_BYTES,
  errorResponse,
  isPlainRecord,
  okResponse,
  parseClientApplyParams,
  parseClientPrepareParams,
  readPreImage,
  sanitizeWorkerText,
  sha256Hex,
  type FileCasApplyParams,
  type FileCasPrepareParams,
  type FileEditorResponse,
  type IntegrationApplyParams,
  type IntegrationClientParams,
} from "./file-editor-protocol";

const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

class FileCasConflictError extends Error {
  constructor(readonly details: Record<string, unknown>, message: string) {
    super(message);
  }
}

class FileCasRefusalError extends Error {}

function buildWorkerConfig(params: Pick<IntegrationClientParams, "port" | "hostname" | "unauthenticatedLoopbackListener">): OcxConfig {
  return {
    ...getDefaultConfig(),
    port: params.port,
    ...(params.hostname !== undefined ? { hostname: params.hostname } : {}),
    ...(params.unauthenticatedLoopbackListener !== undefined
      ? { unauthenticatedLoopbackListener: { enabled: params.unauthenticatedLoopbackListener } }
      : {}),
  };
}

function buildIntegrationInput(params: IntegrationClientParams): IntegrationWriteInput {
  const store = params.storeRoot ? createIntegrationStateStore(params.storeRoot) : createIntegrationStateStore();
  return {
    clientId: params.clientId,
    models: params.models,
    config: buildWorkerConfig(params),
    port: params.port,
    store,
    ...(params.home !== undefined ? { home: params.home } : {}),
    ...(params.env !== undefined ? { env: params.env } : {}),
    ...(params.modelNames !== undefined ? { modelNames: params.modelNames } : {}),
    ...(params.droidReasoningDefaults !== undefined ? { droidReasoningDefaults: params.droidReasoningDefaults } : {}),
  };
}

function observeLogicalIntegrationPreImage(
  input: IntegrationWriteInput,
  operation: IntegrationPlanOperation,
  opId?: string,
): { ok: true; existed: boolean; sha256: string | null; bytes: number } | { ok: false; message: string } {
  if (operation !== "restore") {
    const observed = observeIntegration(input, { maintenance: false, recover: false }, operation);
    if (observed.failed) return { ok: false, message: observed.failed.message };
    return {
      ok: true,
      existed: observed.before !== null,
      sha256: observed.before === null ? null : sha256Hex(observed.before),
      bytes: observed.before === null ? 0 : Buffer.byteLength(observed.before, "utf8"),
    };
  }
  if (!opId) return { ok: false, message: "restore requires opId" };
  const store = input.store ?? createIntegrationStateStore();
  const entry = store.findOperation(opId);
  if (!entry) return { ok: false, message: "operation not found in integration journal" };
  if (entry.clientId !== input.clientId) return { ok: false, message: "journal operation belongs to a different client" };
  let io = input.io ?? defaultIntegrationIO(store);
  if (input.clientId === "cline") io = createClineIO(io, entry.configPath, store, false);
  io = clientFileIO(input.clientId, io, entry.configPath, input.env);
  const loaded = loadTarget(io, entry.configPath);
  if (!loaded.ok) return { ok: false, message: targetFailureMessage(entry.configPath, loaded) };
  return {
    ok: true,
    existed: loaded.before !== null,
    sha256: loaded.before === null ? null : sha256Hex(loaded.before),
    bytes: loaded.before === null ? 0 : Buffer.byteLength(loaded.before, "utf8"),
  };
}

function computeFileCasNextContent(
  params: FileCasPrepareParams,
  beforeText: string | null,
): { ok: true; nextText: string; changedKeys: string[] } | { ok: false; message: string } {
  if (params.format === "text") {
    const nextText = params.nextContent ?? "";
    if (Buffer.byteLength(nextText, "utf8") > MAX_PREIMAGE_BYTES) {
      return { ok: false, message: "nextContent exceeds maximum allowed file size" };
    }
    return { ok: true, nextText, changedKeys: ["$content"] };
  }
  if (params.nextContent !== undefined) {
    if (Buffer.byteLength(params.nextContent, "utf8") > MAX_PREIMAGE_BYTES) {
      return { ok: false, message: "nextContent exceeds maximum allowed file size" };
    }
    try { JSON.parse(params.nextContent); } catch { return { ok: false, message: "nextContent is not valid JSON" }; }
    return { ok: true, nextText: params.nextContent, changedKeys: ["$document"] };
  }
  let doc: Record<string, unknown> = {};
  if (beforeText !== null && beforeText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(beforeText);
      if (!isPlainRecord(parsed)) return { ok: false, message: "target JSON document root must be an object" };
      doc = { ...parsed };
    } catch {
      return { ok: false, message: "target file contains invalid JSON" };
    }
  }
  const changedKeys: string[] = [];
  for (const [key, value] of Object.entries(params.jsonPatch ?? {})) {
    if (FORBIDDEN_PATCH_KEYS.has(key)) return { ok: false, message: `jsonPatch contains forbidden key: ${key}` };
    if (value === undefined) continue;
    doc[key] = value;
    changedKeys.push(key);
  }
  const nextText = `${JSON.stringify(doc, null, 2)}\n`;
  if (Buffer.byteLength(nextText, "utf8") > MAX_PREIMAGE_BYTES) {
    return { ok: false, message: "patched JSON exceeds maximum allowed file size" };
  }
  return { ok: true, nextText, changedKeys };
}

export function handleClientPrepare(id: string, rawParams: Record<string, unknown>): FileEditorResponse {
  const parsed = parseClientPrepareParams(rawParams);
  if (!parsed.ok) return errorResponse(id, "INVALID_REQUEST", parsed.message, false);
  const params = parsed.value;
  if (params.mode === "file-cas") {
    const absPath = resolve(params.targetPath);
    const pre = readPreImage(absPath);
    if (!pre.ok) return errorResponse(id, "REFUSED", pre.message, false);
    const next = computeFileCasNextContent(params, pre.snapshot.text);
    if (!next.ok) return errorResponse(id, "REFUSED", next.message, false);
    const postSha = sha256Hex(next.nextText);
    const willChange = !pre.snapshot.existed || pre.snapshot.sha256 !== postSha;
    return okResponse(id, {
      mode: "file-cas",
      targetPath: sanitizeWorkerText(absPath),
      preImage: { existed: pre.snapshot.existed, sha256: pre.snapshot.sha256, bytes: pre.snapshot.bytes },
      postImageSha256: postSha,
      canApply: true,
      willChange,
      changes: next.changedKeys.map(key => ({ kind: pre.snapshot.existed ? "replace" : "add", path: key })),
      journalIntent: { mode: "file-cas", existed: pre.snapshot.existed, preImageSha256: pre.snapshot.sha256, postImageSha256: postSha, willChange },
    });
  }
  const input = buildIntegrationInput(params);
  const plan = previewIntegration(input, {
    operation: params.operation,
    ...(params.opId !== undefined ? { opId: params.opId } : {}),
    ...(params.confirmDrift !== undefined ? { confirmDrift: params.confirmDrift } : {}),
  });
  const observedPre = observeLogicalIntegrationPreImage(input, params.operation, params.opId);
  const preImage = observedPre.ok
    ? { existed: observedPre.existed, sha256: observedPre.sha256, bytes: observedPre.bytes }
    : { existed: false, sha256: null, bytes: 0 };
  return okResponse(id, {
    mode: "integration",
    clientId: params.clientId,
    operation: params.operation,
    plan,
    preImage,
    journalIntent: {
      mode: "integration",
      clientId: params.clientId,
      operation: params.operation,
      planFingerprint: plan.fingerprint,
      existed: preImage.existed,
      preImageSha256: preImage.sha256,
      willChange: plan.willChange,
      changes: plan.changes,
    },
  });
}

function assertFileCasMatches(targetPath: string, expectedExisted: boolean, expectedSha: string | null): void {
  const current = readPreImage(targetPath);
  if (!current.ok) throw new FileCasRefusalError(current.message);
  if (current.snapshot.existed !== expectedExisted || current.snapshot.sha256 !== expectedSha) {
    throw new FileCasConflictError(
      {
        outcome: "conflict",
        expectedExisted,
        actualExisted: current.snapshot.existed,
        expectedPreImageSha256: expectedSha,
        actualPreImageSha256: current.snapshot.sha256,
      },
      "target file changed since prepare; aborting write",
    );
  }
}

async function applyFileCas(id: string, params: FileCasApplyParams): Promise<FileEditorResponse> {
  const off = clientWriteRefusal();
  if (off) return errorResponse(id, "REFUSED", off, false, { reason: "client_writers_disabled" });
  const absPath = resolve(params.targetPath);
  const dir = dirname(absPath);
  if (!existsSync(dir)) {
    if (params.expectedExisted) {
      return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", "target file no longer exists; aborting write", true, {
        outcome: "conflict",
        expectedExisted: true,
        actualExisted: false,
        expectedPreImageSha256: params.expectedPreImageSha256,
        actualPreImageSha256: null,
      });
    }
    const probe = computeFileCasNextContent(params, null);
    if (!probe.ok) return errorResponse(id, "REFUSED", probe.message, false);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    return await withIntegrationWriterLock(absPath, "file-editor-worker:file-cas", async () => {
      const current = readPreImage(absPath);
      if (!current.ok) return errorResponse(id, "REFUSED", current.message, false);
      if (current.snapshot.existed !== params.expectedExisted || current.snapshot.sha256 !== params.expectedPreImageSha256) {
        return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", "target file changed since prepare; aborting write", true, {
          outcome: "conflict",
          expectedExisted: params.expectedExisted,
          actualExisted: current.snapshot.existed,
          expectedPreImageSha256: params.expectedPreImageSha256,
          actualPreImageSha256: current.snapshot.sha256,
        });
      }
      const next = computeFileCasNextContent(params, current.snapshot.text);
      if (!next.ok) return errorResponse(id, "REFUSED", next.message, false);
      const postSha = sha256Hex(next.nextText);
      if (current.snapshot.existed && current.snapshot.sha256 === postSha) {
        return okResponse(id, { outcome: "unchanged", changed: false, postImageSha256: postSha });
      }
      assertIntegrationWriteOwnership(absPath);
      atomicWriteFileNoFollowUnclaimed(absPath, next.nextText, {
        syncBeforeRename: true,
        validateBeforeRename: target => assertFileCasMatches(target, params.expectedExisted, params.expectedPreImageSha256),
      });
      syncParentDirectory(absPath);
      return okResponse(id, { outcome: "applied", changed: true, postImageSha256: postSha });
    });
  } catch (error) {
    if (error instanceof FileCasConflictError) {
      return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", error.message, true, error.details);
    }
    if (error instanceof FileCasRefusalError) {
      return errorResponse(id, "REFUSED", error.message, false, { outcome: "refused" });
    }
    if (error instanceof IntegrationWriterLockBusyError) {
      return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", "target file writer lock is busy", true, { outcome: "conflict" });
    }
    const detail = error instanceof Error ? error.message : String(error);
    return errorResponse(id, "UNCERTAIN_WRITE", `file write failed: ${detail}`, false, { outcome: "uncertain" });
  }
}

function mapWriteOutcome(id: string, outcome: WriteOutcome): FileEditorResponse {
  if (outcome.ok) {
    return okResponse(id, {
      outcome: outcome.changed ? "applied" : "unchanged",
      changed: outcome.changed,
      state: outcome.state,
      clientId: outcome.clientId,
      ...(outcome.opId ? { opId: outcome.opId } : {}),
      message: sanitizeWorkerText(outcome.message),
    });
  }
  if (outcome.residual) {
    return errorResponse(id, "UNCERTAIN_WRITE", outcome.message, false, {
      outcome: "uncertain", reason: outcome.reason, state: outcome.state, clientId: outcome.clientId, residual: true,
    });
  }
  const conflict = outcome.reason === "conflict";
  return errorResponse(id, conflict ? "CONCURRENT_EDIT_CONFLICT" : "REFUSED", outcome.message, conflict, {
    outcome: conflict ? "conflict" : "refused", reason: outcome.reason, state: outcome.state, clientId: outcome.clientId,
  });
}

async function applyIntegrationOp(id: string, params: IntegrationApplyParams): Promise<FileEditorResponse> {
  const input = buildIntegrationInput(params);
  let casConflict: Record<string, unknown> | null = null;
  const checkPreImageAndPlan = (frozen: IntegrationWriteInput): WriteOutcome | null => {
    const current = observeLogicalIntegrationPreImage(frozen, params.operation, params.opId);
    if (!current.ok) {
      return { ok: false, reason: "unsafe", state: "unsafe", clientId: params.clientId, message: current.message };
    }
    if (current.existed !== params.expectedExisted || current.sha256 !== params.expectedPreImageSha256) {
      casConflict = {
        outcome: "conflict",
        expectedExisted: params.expectedExisted,
        actualExisted: current.existed,
        expectedPreImageSha256: params.expectedPreImageSha256,
        actualPreImageSha256: current.sha256,
      };
      return { ok: false, reason: "conflict", state: "conflict", clientId: params.clientId, message: "target file changed since prepare; aborting write" };
    }
    const plan = previewIntegration(frozen, {
      operation: params.operation,
      ...(params.opId !== undefined ? { opId: params.opId } : {}),
      ...(params.confirmDrift !== undefined ? { confirmDrift: params.confirmDrift } : {}),
    });
    if (!plan.canApply || plan.fingerprint !== params.expectedPlanFingerprint) {
      casConflict = {
        outcome: "conflict",
        expectedPlanFingerprint: params.expectedPlanFingerprint,
        actualPlanFingerprint: plan.fingerprint,
        canApply: plan.canApply,
      };
      return { ok: false, reason: "conflict", state: plan.state, clientId: params.clientId, message: "prepared plan no longer matches target state" };
    }
    return null;
  };
  const options: CoordinatedIntegrationOptions = {
    revalidate: async frozen => checkPreImageAndPlan(frozen),
    ...(params.operation === "restore" ? { restoreGuard: frozen => checkPreImageAndPlan(frozen) } : {}),
  };
  let outcome: WriteOutcome;
  if (params.operation === "apply") outcome = await applyIntegrationCoordinated(input, options);
  else if (params.operation === "overwrite") outcome = await overwriteIntegrationCoordinated(input, options);
  else if (params.operation === "disable") outcome = await disableIntegrationCoordinated(input, options);
  else {
    if (!params.opId) return errorResponse(id, "INVALID_REQUEST", "restore requires opId", false);
    outcome = await restoreIntegrationCoordinated({ ...input, opId: params.opId, confirmDrift: params.confirmDrift }, options);
  }
  if (!outcome.ok && casConflict !== null) return errorResponse(id, "CONCURRENT_EDIT_CONFLICT", outcome.message, true, casConflict);
  return mapWriteOutcome(id, outcome);
}

export async function handleClientApply(id: string, rawParams: Record<string, unknown>): Promise<FileEditorResponse> {
  const parsed = parseClientApplyParams(rawParams);
  if (!parsed.ok) return errorResponse(id, "INVALID_REQUEST", parsed.message, false);
  return parsed.value.mode === "file-cas" ? applyFileCas(id, parsed.value) : applyIntegrationOp(id, parsed.value);
}
