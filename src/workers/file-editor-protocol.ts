import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { ExportModel } from "../clients/config-export";
import type { ExportModelNames } from "../clients/config-export/model-names";
import type { BaseSelection, CustomLayer } from "../codex/prompt-layers";
import { isMissingPathError } from "../config/atomic-write";
import type { IntegrationPlanOperation } from "../integrations/mutation-plan";
import { isIntegrationClientId, type IntegrationClientId } from "../integrations/registry";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { editableText, NotUtf8Error } from "../lib/editable-text";
import { redactSecretString, redactUserPath } from "../lib/redact";

export const FILE_EDITOR_PROTOCOL_VERSION = 1 as const;
export const MAX_WORKER_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_PREIMAGE_BYTES = 4 * 1024 * 1024;

export const FILE_EDITOR_OPERATIONS = [
  "worker.ping",
  "client.prepare",
  "client.apply",
  "routing.restore",
  "codex-app.restart",
  "codex-settings.apply",
] as const;

type FileEditorOperation = (typeof FILE_EDITOR_OPERATIONS)[number];

type FileEditorErrorCode =
  | "INVALID_JSON" | "INVALID_REQUEST" | "UNSUPPORTED_VERSION" | "UNKNOWN_OPERATION"
  | "CONCURRENT_EDIT_CONFLICT" | "UNCERTAIN_WRITE" | "REFUSED" | "CANCELLED" | "INTERNAL_ERROR";

interface FileEditorError {
  readonly code: FileEditorErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface FileEditorRequest<TParams = Record<string, unknown>> {
  readonly id: string;
  readonly version: typeof FILE_EDITOR_PROTOCOL_VERSION;
  readonly op: FileEditorOperation;
  readonly params: TParams;
}

interface FileEditorSuccessResponse {
  readonly id: string | null;
  readonly version: typeof FILE_EDITOR_PROTOCOL_VERSION;
  readonly ok: true;
  readonly result: Record<string, unknown>;
}

interface FileEditorErrorResponse {
  readonly id: string | null;
  readonly version: typeof FILE_EDITOR_PROTOCOL_VERSION;
  readonly ok: false;
  readonly error: FileEditorError;
}

export type FileEditorResponse = FileEditorSuccessResponse | FileEditorErrorResponse;

export interface IntegrationClientParams {
  readonly mode: "integration";
  readonly clientId: IntegrationClientId;
  readonly operation: IntegrationPlanOperation;
  readonly models: readonly ExportModel[];
  readonly port: number;
  readonly hostname?: string;
  readonly unauthenticatedLoopbackListener?: boolean;
  readonly home?: string;
  readonly env?: Record<string, string>;
  readonly storeRoot?: string;
  readonly modelNames?: ExportModelNames;
  readonly droidReasoningDefaults?: Record<string, string>;
  readonly opId?: string;
  readonly confirmDrift?: boolean;
}

export interface FileCasPrepareParams {
  readonly mode: "file-cas";
  readonly targetPath: string;
  readonly format: "json" | "text";
  readonly jsonPatch?: Record<string, unknown>;
  readonly nextContent?: string;
}

export interface FileCasApplyParams extends FileCasPrepareParams {
  readonly expectedExisted: boolean;
  readonly expectedPreImageSha256: string | null;
}

export interface IntegrationApplyParams extends IntegrationClientParams {
  readonly expectedPlanFingerprint: string;
  readonly expectedExisted: boolean;
  readonly expectedPreImageSha256: string | null;
}

type ClientPrepareParams = IntegrationClientParams | FileCasPrepareParams;
type ClientApplyParams = IntegrationApplyParams | FileCasApplyParams;

interface RoutingRestoreParams {
  readonly targets: readonly ("codex" | "grok")[];
  readonly revalidateDesiredState?: boolean;
  readonly removeProviderTable?: boolean;
  readonly grokHome?: string;
}

interface CodexAppRestartParams {
  readonly mode: "full" | "desktop-app";
  readonly port?: number;
}

export type CodexSettingsApplyParams =
  | {
    readonly target: "role-model";
    readonly codexHome: string;
    readonly role: string;
    readonly model?: string;
    readonly effort?: string | null;
    readonly expectedPreImageSha256?: string | null;
  }
  | {
    readonly target: "prompt-layers";
    readonly action: "set-toggle" | "select-base" | "write-base" | "write-custom-layers" | "recover";
    readonly codexHome?: string;
    readonly revision?: string;
    readonly toggleId?: string;
    readonly enabled?: boolean | null;
    readonly selection?: BaseSelection;
    readonly variantId?: string;
    readonly title?: string;
    readonly body?: string;
    readonly layers?: readonly CustomLayer[];
  }
  | {
    readonly target: "config-inject";
    readonly port: number;
    readonly expectedPreImageSha256?: string | null;
    readonly validateOnly?: boolean;
    readonly explicitConnect?: boolean;
  };

interface PreImageSnapshot {
  readonly existed: boolean;
  readonly sha256: string | null;
  readonly bytes: number;
  readonly text: string | null;
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; message: string };

const VALID_OPS = new Set<string>(FILE_EDITOR_OPERATIONS);
const VALID_PLAN_OPS = new Set<string>(["apply", "overwrite", "disable", "restore"]);
const VALID_PROMPT_ACTIONS = new Set(["set-toggle", "select-base", "write-base", "write-custom-layers", "recover"]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const UNSAFE_ROLE_RE = /[/\\]|\.\.|[\x00-\x1f\x7f]/;

export function sanitizeWorkerText(input: string): string {
  return redactSecretString(redactUserPath(input));
}

function sanitizeUnknown(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") return sanitizeWorkerText(value);
  if (Array.isArray(value)) return value.map(item => sanitizeUnknown(item, depth + 1));
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeUnknown(v, depth + 1);
    return out;
  }
  return value;
}

export function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function readPreImage(filePath: string): { ok: true; snapshot: PreImageSnapshot } | { ok: false; message: string } {
  try {
    if (!lstatSync(filePath).isFile()) return { ok: false, message: "target path is not a regular file" };
    const raw = readBoundedRegularFileSync(filePath, MAX_PREIMAGE_BYTES);
    const text = editableText(raw, filePath);
    return {
      ok: true,
      snapshot: { existed: true, sha256: sha256Hex(raw), bytes: raw.byteLength, text },
    };
  } catch (error) {
    if (isMissingPathError(error)) {
      return { ok: true, snapshot: { existed: false, sha256: null, bytes: 0, text: null } };
    }
    if (error instanceof NotUtf8Error) {
      return { ok: false, message: "target file is not valid UTF-8 text; save it as UTF-8 first" };
    }
    return { ok: false, message: sanitizeWorkerText(error instanceof Error ? error.message : String(error)) };
  }
}

export function okResponse(id: string | null, result: Record<string, unknown>): FileEditorSuccessResponse {
  return { id, version: FILE_EDITOR_PROTOCOL_VERSION, ok: true, result };
}

export function errorResponse(
  id: string | null,
  code: FileEditorErrorCode,
  message: string,
  retryable: boolean,
  details?: Readonly<Record<string, unknown>>,
): FileEditorErrorResponse {
  const sanitizedDetails = details ? (sanitizeUnknown(details) as Record<string, unknown>) : undefined;
  return {
    id,
    version: FILE_EDITOR_PROTOCOL_VERSION,
    ok: false,
    error: { code, message: sanitizeWorkerText(message), retryable, ...(sanitizedDetails ? { details: sanitizedDetails } : {}) },
  };
}

export function serializeWorkerResponse(response: FileEditorResponse): string {
  return `${JSON.stringify(response)}\n`;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function parseWorkerRequestLine(
  rawLine: string,
): { ok: true; request: FileEditorRequest } | { ok: false; response: FileEditorErrorResponse } {
  if (Buffer.byteLength(rawLine, "utf8") > MAX_WORKER_LINE_BYTES) {
    return { ok: false, response: errorResponse(null, "INVALID_REQUEST", "request line exceeds maximum size", false) };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(rawLine); }
  catch { return { ok: false, response: errorResponse(null, "INVALID_JSON", "malformed JSON request line", false) }; }
  if (!isPlainRecord(parsed)) return { ok: false, response: errorResponse(null, "INVALID_REQUEST", "request must be a JSON object", false) };
  const id = typeof parsed.id === "string" && parsed.id.trim().length > 0 && parsed.id.length <= 128 ? parsed.id : null;
  if (id === null) return { ok: false, response: errorResponse(null, "INVALID_REQUEST", "request id must be a non-empty string", false) };
  if (parsed.version !== FILE_EDITOR_PROTOCOL_VERSION) {
    return { ok: false, response: errorResponse(id, "UNSUPPORTED_VERSION", `unsupported protocol version; expected ${FILE_EDITOR_PROTOCOL_VERSION}`, false) };
  }
  if (typeof parsed.op !== "string" || parsed.op.length === 0) {
    return { ok: false, response: errorResponse(id, "INVALID_REQUEST", "request op must be a non-empty string", false) };
  }
  if (!VALID_OPS.has(parsed.op)) return { ok: false, response: errorResponse(id, "UNKNOWN_OPERATION", `unknown operation: ${parsed.op}`, false) };
  const params = parsed.params === undefined ? {} : parsed.params;
  if (!isPlainRecord(params)) return { ok: false, response: errorResponse(id, "INVALID_REQUEST", "request params must be an object", false) };
  return { ok: true, request: { id, version: FILE_EDITOR_PROTOCOL_VERSION, op: parsed.op as FileEditorOperation, params } };
}

function parseStringRecord(value: unknown, field: string): ParseResult<Record<string, string> | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isPlainRecord(value)) return { ok: false, message: `${field} must be a string record` };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") return { ok: false, message: `${field}.${k} must be a string` };
    out[k] = v;
  }
  return { ok: true, value: out };
}

const EXPORT_MODEL_STRING_FIELDS = ["aliasNamespaced", "nestedNamespaced", "displayName", "defaultReasoningEffort"] as const;
const EXPORT_MODEL_BOOL_FIELDS = [
  "fastRowAvailable", "native", "supportsThinkingToggle", "supportsReasoningEffort",
  "defaultThinkingEnabled", "supportsTools", "supportsReasoning", "supportsReasoningSummaries",
] as const;
const EXPORT_MODEL_NUM_FIELDS = ["contextWindow", "maxTokens", "defaultMaxTokens", "maxInputTokens"] as const;
const EXPORT_MODEL_STR_ARRAY_FIELDS = ["inputModalities", "reasoningEfforts"] as const;

function parseExportModels(value: unknown): ParseResult<ExportModel[]> {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, message: "models must be an array" };
  const models: ExportModel[] = [];
  for (const item of value) {
    if (!isPlainRecord(item) || typeof item.namespaced !== "string" || typeof item.provider !== "string" || typeof item.id !== "string") {
      return { ok: false, message: "each model entry requires namespaced, provider, and id strings" };
    }
    const model: ExportModel = { namespaced: item.namespaced, provider: item.provider, id: item.id };
    for (const key of EXPORT_MODEL_STRING_FIELDS) {
      if (item[key] === undefined) continue;
      if (typeof item[key] !== "string") return { ok: false, message: `model.${key} must be a string` };
      model[key] = item[key];
    }
    for (const key of EXPORT_MODEL_BOOL_FIELDS) {
      if (item[key] === undefined) continue;
      if (typeof item[key] !== "boolean") return { ok: false, message: `model.${key} must be a boolean` };
      model[key] = item[key];
    }
    for (const key of EXPORT_MODEL_NUM_FIELDS) {
      if (item[key] === undefined) continue;
      if (typeof item[key] !== "number" || !Number.isFinite(item[key])) return { ok: false, message: `model.${key} must be a finite number` };
      model[key] = item[key];
    }
    for (const key of EXPORT_MODEL_STR_ARRAY_FIELDS) {
      if (item[key] === undefined) continue;
      if (!Array.isArray(item[key]) || !item[key].every(entry => typeof entry === "string")) {
        return { ok: false, message: `model.${key} must be a string array` };
      }
      model[key] = [...item[key]];
    }
    models.push(model);
  }
  return { ok: true, value: models };
}

function isValidPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function parseIntegrationParams(raw: Record<string, unknown>): ParseResult<IntegrationClientParams> {
  if (typeof raw.clientId !== "string" || !isIntegrationClientId(raw.clientId)) {
    return { ok: false, message: "clientId must be a supported integration client identifier" };
  }
  const operation = raw.operation === undefined ? "apply" : raw.operation;
  if (typeof operation !== "string" || !VALID_PLAN_OPS.has(operation)) {
    return { ok: false, message: "operation must be apply, overwrite, disable, or restore" };
  }
  const port = raw.port === undefined ? 3000 : raw.port;
  if (!isValidPort(port)) return { ok: false, message: "port must be an integer between 1 and 65535" };
  const models = parseExportModels(raw.models);
  if (!models.ok) return models;
  const env = parseStringRecord(raw.env, "env");
  if (!env.ok) return env;
  const droid = parseStringRecord(raw.droidReasoningDefaults, "droidReasoningDefaults");
  if (!droid.ok) return droid;
  if (raw.modelNames !== undefined && raw.modelNames !== "routed" && raw.modelNames !== "alias") {
    return { ok: false, message: "modelNames must be routed or alias" };
  }
  return {
    ok: true,
    value: {
      mode: "integration",
      clientId: raw.clientId,
      operation: operation as IntegrationPlanOperation,
      models: models.value,
      port,
      ...(typeof raw.hostname === "string" ? { hostname: raw.hostname } : {}),
      ...(typeof raw.unauthenticatedLoopbackListener === "boolean" ? { unauthenticatedLoopbackListener: raw.unauthenticatedLoopbackListener } : {}),
      ...(typeof raw.home === "string" ? { home: raw.home } : {}),
      ...(env.value ? { env: env.value } : {}),
      ...(typeof raw.storeRoot === "string" ? { storeRoot: raw.storeRoot } : {}),
      ...(raw.modelNames ? { modelNames: raw.modelNames } : {}),
      ...(droid.value ? { droidReasoningDefaults: droid.value } : {}),
      ...(typeof raw.opId === "string" ? { opId: raw.opId } : {}),
      ...(typeof raw.confirmDrift === "boolean" ? { confirmDrift: raw.confirmDrift } : {}),
    },
  };
}

function parseFileCasBase(raw: Record<string, unknown>): ParseResult<FileCasPrepareParams> {
  if (typeof raw.targetPath !== "string" || raw.targetPath.trim().length === 0) {
    return { ok: false, message: "targetPath must be a non-empty path" };
  }
  const format = raw.format === undefined ? "json" : raw.format;
  if (format !== "json" && format !== "text") return { ok: false, message: "format must be json or text" };
  if (format === "text") {
    if (typeof raw.nextContent !== "string") return { ok: false, message: "file-cas text mode requires nextContent" };
    return { ok: true, value: { mode: "file-cas", targetPath: raw.targetPath, format: "text", nextContent: raw.nextContent } };
  }
  if (raw.jsonPatch !== undefined && !isPlainRecord(raw.jsonPatch)) return { ok: false, message: "jsonPatch must be an object" };
  if (raw.nextContent !== undefined && typeof raw.nextContent !== "string") return { ok: false, message: "nextContent must be a string" };
  if (raw.jsonPatch === undefined && raw.nextContent === undefined) {
    return { ok: false, message: "file-cas json mode requires jsonPatch or nextContent" };
  }
  return {
    ok: true,
    value: {
      mode: "file-cas",
      targetPath: raw.targetPath,
      format: "json",
      ...(raw.jsonPatch ? { jsonPatch: raw.jsonPatch } : {}),
      ...(typeof raw.nextContent === "string" ? { nextContent: raw.nextContent } : {}),
    },
  };
}

export function parseClientPrepareParams(raw: Record<string, unknown>): ParseResult<ClientPrepareParams> {
  const mode = raw.mode === undefined ? "integration" : raw.mode;
  if (mode === "integration") return parseIntegrationParams(raw);
  if (mode === "file-cas") return parseFileCasBase(raw);
  return { ok: false, message: "mode must be integration or file-cas" };
}

export function parseClientApplyParams(raw: Record<string, unknown>): ParseResult<ClientApplyParams> {
  const mode = raw.mode === undefined ? "integration" : raw.mode;
  if (typeof raw.expectedExisted !== "boolean") return { ok: false, message: "expectedExisted must be a boolean" };
  const sha = raw.expectedPreImageSha256;
  if (sha !== null && (typeof sha !== "string" || !SHA256_HEX_RE.test(sha))) {
    return { ok: false, message: "expectedPreImageSha256 must be null or a 64-char hex sha256" };
  }
  if (raw.expectedExisted !== (sha !== null)) {
    return { ok: false, message: "expectedPreImageSha256 presence must match expectedExisted" };
  }
  if (mode === "integration") {
    if (typeof raw.expectedPlanFingerprint !== "string" || raw.expectedPlanFingerprint.length === 0) {
      return { ok: false, message: "expectedPlanFingerprint must be a non-empty string" };
    }
    const base = parseIntegrationParams(raw);
    if (!base.ok) return base;
    return {
      ok: true,
      value: { ...base.value, expectedPlanFingerprint: raw.expectedPlanFingerprint, expectedExisted: raw.expectedExisted, expectedPreImageSha256: sha },
    };
  }
  if (mode === "file-cas") {
    const base = parseFileCasBase(raw);
    if (!base.ok) return base;
    return { ok: true, value: { ...base.value, expectedExisted: raw.expectedExisted, expectedPreImageSha256: sha } };
  }
  return { ok: false, message: "mode must be integration or file-cas" };
}

export function parseRoutingRestoreParams(raw: Record<string, unknown>): ParseResult<RoutingRestoreParams> {
  const targetsRaw = raw.targets === undefined ? ["codex"] : raw.targets;
  if (!Array.isArray(targetsRaw) || targetsRaw.length === 0) return { ok: false, message: "targets must be a non-empty array" };
  const targets: ("codex" | "grok")[] = [];
  for (const item of targetsRaw) {
    if (item !== "codex" && item !== "grok") return { ok: false, message: "targets entries must be codex or grok" };
    if (!targets.includes(item)) targets.push(item);
  }
  return {
    ok: true,
    value: {
      targets,
      ...(typeof raw.revalidateDesiredState === "boolean" ? { revalidateDesiredState: raw.revalidateDesiredState } : {}),
      ...(typeof raw.removeProviderTable === "boolean" ? { removeProviderTable: raw.removeProviderTable } : {}),
      ...(typeof raw.grokHome === "string" ? { grokHome: raw.grokHome } : {}),
    },
  };
}

export function parseCodexAppRestartParams(raw: Record<string, unknown>): ParseResult<CodexAppRestartParams> {
  const mode = raw.mode === undefined ? "full" : raw.mode;
  if (mode !== "full" && mode !== "desktop-app") return { ok: false, message: "mode must be full or desktop-app" };
  if (raw.port !== undefined && !isValidPort(raw.port)) {
    return { ok: false, message: "port must be an integer between 1 and 65535" };
  }
  return { ok: true, value: { mode, ...(typeof raw.port === "number" ? { port: raw.port } : {}) } };
}

function parseOptionalSha256(value: unknown): ParseResult<string | null | undefined> {
  if (value === undefined || value === null) return { ok: true, value };
  if (typeof value === "string" && SHA256_HEX_RE.test(value)) return { ok: true, value };
  return { ok: false, message: "expectedPreImageSha256 must be null or a 64-char hex sha256" };
}

function parseRoleModelParams(raw: Record<string, unknown>): ParseResult<Extract<CodexSettingsApplyParams, { target: "role-model" }>> {
  if (typeof raw.codexHome !== "string" || raw.codexHome.trim().length === 0) return { ok: false, message: "codexHome must be a non-empty string" };
  if (typeof raw.role !== "string" || raw.role.trim().length === 0 || raw.role === "." || UNSAFE_ROLE_RE.test(raw.role)) {
    return { ok: false, message: "role must be a safe non-empty role name" };
  }
  if (raw.model !== undefined && typeof raw.model !== "string") return { ok: false, message: "model must be a string" };
  if (raw.effort !== undefined && raw.effort !== null && typeof raw.effort !== "string") return { ok: false, message: "effort must be a string or null" };
  if (raw.model === undefined && raw.effort === undefined) return { ok: false, message: "role-model requires model, effort, or both" };
  const sha = parseOptionalSha256(raw.expectedPreImageSha256);
  if (!sha.ok) return sha;
  return {
    ok: true,
    value: {
      target: "role-model",
      codexHome: raw.codexHome,
      role: raw.role,
      ...(raw.model !== undefined ? { model: raw.model } : {}),
      ...(raw.effort !== undefined ? { effort: raw.effort } : {}),
      ...(sha.value !== undefined ? { expectedPreImageSha256: sha.value } : {}),
    },
  };
}

function parseBaseSelection(raw: unknown): ParseResult<BaseSelection | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isPlainRecord(raw)) return { ok: false, message: "selection must be an object" };
  if (raw.kind === "default") return { ok: true, value: { kind: "default" } };
  if (raw.kind === "variant" && typeof raw.id === "string" && raw.id.length > 0) return { ok: true, value: { kind: "variant", id: raw.id } };
  if (raw.kind === "external" && typeof raw.path === "string" && raw.path.length > 0) return { ok: true, value: { kind: "external", path: raw.path } };
  return { ok: false, message: "selection must specify default, variant(id), or external(path)" };
}

function parseCustomLayers(raw: unknown): ParseResult<CustomLayer[] | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return { ok: false, message: "layers must be an array" };
  const layers: CustomLayer[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.id !== "string" || typeof item.title !== "string" || typeof item.body !== "string" || typeof item.enabled !== "boolean") {
      return { ok: false, message: "each layer requires string id, title, body, and boolean enabled" };
    }
    layers.push({ id: item.id, title: item.title, body: item.body, enabled: item.enabled });
  }
  return { ok: true, value: layers };
}

function parsePromptLayersParams(raw: Record<string, unknown>): ParseResult<Extract<CodexSettingsApplyParams, { target: "prompt-layers" }>> {
  if (typeof raw.action !== "string" || !VALID_PROMPT_ACTIONS.has(raw.action)) {
    return { ok: false, message: "prompt-layers action must be set-toggle, select-base, write-base, write-custom-layers, or recover" };
  }
  if (raw.action !== "recover" && (typeof raw.revision !== "string" || raw.revision.length === 0)) {
    return { ok: false, message: "prompt-layers mutations require a non-empty revision" };
  }
  const selection = parseBaseSelection(raw.selection);
  if (!selection.ok) return selection;
  const layers = parseCustomLayers(raw.layers);
  if (!layers.ok) return layers;
  return {
    ok: true,
    value: {
      target: "prompt-layers",
      action: raw.action as "set-toggle" | "select-base" | "write-base" | "write-custom-layers" | "recover",
      ...(typeof raw.codexHome === "string" ? { codexHome: raw.codexHome } : {}),
      ...(typeof raw.revision === "string" ? { revision: raw.revision } : {}),
      ...(typeof raw.toggleId === "string" ? { toggleId: raw.toggleId } : {}),
      ...(raw.enabled === null || typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
      ...(selection.value ? { selection: selection.value } : {}),
      ...(typeof raw.variantId === "string" ? { variantId: raw.variantId } : {}),
      ...(typeof raw.title === "string" ? { title: raw.title } : {}),
      ...(typeof raw.body === "string" ? { body: raw.body } : {}),
      ...(layers.value ? { layers: layers.value } : {}),
    },
  };
}

function parseConfigInjectParams(raw: Record<string, unknown>): ParseResult<Extract<CodexSettingsApplyParams, { target: "config-inject" }>> {
  if (!isValidPort(raw.port)) return { ok: false, message: "port must be an integer between 1 and 65535" };
  const sha = parseOptionalSha256(raw.expectedPreImageSha256);
  if (!sha.ok) return sha;
  return {
    ok: true,
    value: {
      target: "config-inject",
      port: raw.port,
      ...(sha.value !== undefined ? { expectedPreImageSha256: sha.value } : {}),
      ...(typeof raw.validateOnly === "boolean" ? { validateOnly: raw.validateOnly } : {}),
      ...(typeof raw.explicitConnect === "boolean" ? { explicitConnect: raw.explicitConnect } : {}),
    },
  };
}

export function parseCodexSettingsApplyParams(raw: Record<string, unknown>): ParseResult<CodexSettingsApplyParams> {
  if (raw.target === "role-model") return parseRoleModelParams(raw);
  if (raw.target === "prompt-layers") return parsePromptLayersParams(raw);
  if (raw.target === "config-inject") return parseConfigInjectParams(raw);
  return { ok: false, message: "target must be role-model, prompt-layers, or config-inject" };
}
