import type { HubItemKind } from "./types";

export const HUB_LINK_SCHEMA_VERSION = 1;
export const HUB_LINK_MAX_BYTES = 16 * 1024;
export const HUB_LINK_MAX_ITEMS = 8;
export const HUB_LINK_PREFIX = "ocx://v1/import";

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const VAR_BRACE_RE = /\$\{|\$\(/;
const VAR_DOLLAR_RE = /\$(?:[A-Za-z_0-9][A-Za-z0-9_]*|\$)/;
const VAR_PERCENT_RE = /%[A-Za-z0-9_ ().+-]+%/;
const ENV_OR_HEADER_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const HUB_SECRET_REF_INLINE_RE = /hubsec_[0-9a-f]{32}/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MIXED_UNC_PREFIX_RE = /^[\\/]{2}/;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//i;
const FORBIDDEN_ENABLED_KEYS_LOWER = new Set(["enabled", "desiredenabled", "desired_enabled"]);
const FORBIDDEN_SECRET_KEYS_LOWER = new Set([
  "secretrefs",
  "secret_refs",
  "envsecretrefs",
  "headersecretrefs",
  "http_headers",
  "secrets",
  "secret",
]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_ITEM_KEYS = new Set(["kind", "name", "description", "spec"]);
const ALLOWED_SPEC_KEYS = new Set([
  "transport",
  "command",
  "args",
  "cwd",
  "url",
  "env",
  "headers",
  "format",
  "filename",
  "content",
]);

export type HubLinkErrorCode =
  | "HUB_LINK_INVALID_FORMAT"
  | "HUB_LINK_TOO_LARGE"
  | "HUB_LINK_UNSUPPORTED_SCHEMA"
  | "HUB_LINK_ITEM_COUNT"
  | "HUB_LINK_DUPLICATE_ITEM"
  | "HUB_LINK_ENABLED_FORBIDDEN"
  | "HUB_LINK_VAR_EXPANSION_FORBIDDEN"
  | "HUB_LINK_SECRET_VALUES_FORBIDDEN"
  | "HUB_LINK_INVALID_CWD"
  | "HUB_LINK_INVALID_COMMAND"
  | "HUB_LINK_INVALID_URL"
  | "HUB_LINK_INVALID_ITEM"
  | "HUB_LINK_DRAFT_ACTIVE"
  | "HUB_LINK_DRAFT_NOT_FOUND"
  | "HUB_LINK_DRAFT_EXPIRED"
  | "HUB_LINK_FINGERPRINT_MISMATCH"
  | "HUB_LINK_CONFIRM_COLLISION";

export class HubLinkError extends Error {
  constructor(
    readonly code: HubLinkErrorCode,
    readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = "HubLinkError";
  }
}

export interface HubLinkItemSpec {
  readonly transport?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly url?: string;
  readonly env?: readonly string[];
  readonly headers?: readonly string[];
  readonly format?: string;
  readonly filename?: string;
  readonly content?: string;
}

export interface HubLinkItem {
  readonly kind: HubItemKind;
  readonly name: string;
  readonly description: string | null;
  readonly spec: HubLinkItemSpec;
}

export interface ParsedHubImportLink {
  readonly schema: 1;
  readonly items: readonly HubLinkItem[];
  readonly byteLength: number;
  readonly decodedByteLength: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasVariableExpansion(value: string): boolean {
  return VAR_BRACE_RE.test(value) || VAR_DOLLAR_RE.test(value) || VAR_PERCENT_RE.test(value);
}

function assertCleanPayloadTree(value: unknown, path: string): void {
  if (typeof value === "string") {
    if (hasVariableExpansion(value)) {
      throw new HubLinkError("HUB_LINK_VAR_EXPANSION_FORBIDDEN", 400, `variable expansion syntax is forbidden at ${path}`);
    }
    if (HUB_SECRET_REF_INLINE_RE.test(value)) {
      throw new HubLinkError("HUB_LINK_SECRET_VALUES_FORBIDDEN", 400, `internal secret reference is forbidden in import link at ${path}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertCleanPayloadTree(value[i], `${path}[${i}]`);
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, prop] of Object.entries(value)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, `forbidden key "${key}" at ${path}`);
      }
      const lower = key.toLowerCase();
      if (FORBIDDEN_ENABLED_KEYS_LOWER.has(lower)) {
        throw new HubLinkError("HUB_LINK_ENABLED_FORBIDDEN", 400, `forbidden key "${key}" at ${path}`);
      }
      if (FORBIDDEN_SECRET_KEYS_LOWER.has(lower)) {
        throw new HubLinkError("HUB_LINK_SECRET_VALUES_FORBIDDEN", 400, `forbidden key "${key}" at ${path}`);
      }
      if (hasVariableExpansion(key)) {
        throw new HubLinkError("HUB_LINK_VAR_EXPANSION_FORBIDDEN", 400, `variable expansion syntax is forbidden in key "${key}" at ${path}`);
      }
      assertCleanPayloadTree(prop, `${path}.${key}`);
    }
  }
}

export function validateLinkKeyNameList(raw: unknown, field: "env" | "headers"): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new HubLinkError("HUB_LINK_SECRET_VALUES_FORBIDDEN", 400, `${field} must be an array of key names only; key-value maps and secret values are rejected`);
  }
  const unique = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new HubLinkError("HUB_LINK_SECRET_VALUES_FORBIDDEN", 400, `${field} entries must be key-name strings only`);
    }
    if (entry.includes("=") || entry.includes(":") || CONTROL_CHAR_RE.test(entry)) {
      throw new HubLinkError("HUB_LINK_SECRET_VALUES_FORBIDDEN", 400, `${field} entry must be a bare key name without values`);
    }
    if (!ENV_OR_HEADER_KEY_RE.test(entry)) {
      throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `${field} contains an invalid key name`);
    }
    unique.add(entry);
  }
  return [...unique].sort();
}

export function assertSafeAbsoluteCwd(cwd: string): string {
  if (cwd.length === 0 || CONTROL_CHAR_RE.test(cwd)) {
    throw new HubLinkError("HUB_LINK_INVALID_CWD", 400, "cwd must be a non-empty printable absolute path");
  }
  if (MIXED_UNC_PREFIX_RE.test(cwd)) {
    throw new HubLinkError("HUB_LINK_INVALID_CWD", 400, "UNC paths are forbidden in cwd");
  }
  if (cwd.startsWith("~")) {
    throw new HubLinkError("HUB_LINK_INVALID_CWD", 400, "relative home-expanded cwd is forbidden");
  }
  const isPosixAbs = cwd.startsWith("/") && !cwd.includes("\\");
  const isWindowsAbs = WINDOWS_DRIVE_ABS_RE.test(cwd) && !cwd.slice(2).includes(":");
  if (!isPosixAbs && !isWindowsAbs) {
    throw new HubLinkError("HUB_LINK_INVALID_CWD", 400, "relative or mixed-slash cwd paths are forbidden");
  }
  if (PATH_TRAVERSAL_RE.test(cwd)) {
    throw new HubLinkError("HUB_LINK_INVALID_CWD", 400, "path traversal segments are forbidden in cwd");
  }
  return cwd;
}

export function assertSafeLinkCommand(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new HubLinkError("HUB_LINK_INVALID_COMMAND", 400, "command must be a non-empty printable string");
  }
  if (MIXED_UNC_PREFIX_RE.test(trimmed)) {
    throw new HubLinkError("HUB_LINK_INVALID_COMMAND", 400, "UNC paths are forbidden in command");
  }
  return trimmed;
}

export function assertSafeHttpUrl(rawUrl: string): string {
  if (
    rawUrl.length === 0
    || CONTROL_CHAR_RE.test(rawUrl)
    || /\s/.test(rawUrl)
    || rawUrl.includes("\\")
    || !HTTP_SCHEME_PREFIX_RE.test(rawUrl)
  ) {
    throw new HubLinkError("HUB_LINK_INVALID_URL", 400, "url must be a valid http:// or https:// URL");
  }
  const schemeEnd = rawUrl.indexOf("://");
  const rest = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd >= 0 ? rest.slice(0, authorityEnd) : rest;
  if (authority.length === 0 || authority.includes("@")) {
    throw new HubLinkError("HUB_LINK_INVALID_URL", 400, "URL userinfo or empty authority is forbidden");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HubLinkError("HUB_LINK_INVALID_URL", 400, "url is malformed");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HubLinkError("HUB_LINK_INVALID_URL", 400, "only http:// and https:// URLs are allowed");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new HubLinkError("HUB_LINK_INVALID_URL", 400, "URL userinfo is forbidden");
  }
  if (parsed.hostname.length === 0) {
    throw new HubLinkError("HUB_LINK_INVALID_URL", 400, "URL must include a hostname");
  }
  return rawUrl;
}

function requireOptionalNonEmptyString(
  source: Record<string, unknown>,
  field: string,
  index: number,
): string | undefined {
  const value = source[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `items[${index}].spec.${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeLinkSpec(
  specSource: Record<string, unknown>,
  env: readonly string[],
  headers: readonly string[],
  index: number,
): Record<string, unknown> {
  const spec: Record<string, unknown> = {};
  for (const field of ["transport", "format", "filename"] as const) {
    const val = requireOptionalNonEmptyString(specSource, field, index);
    if (val !== undefined) {
      if (field === "filename" && (val.includes("/") || val.includes("\\") || val === "." || val === ".." || CONTROL_CHAR_RE.test(val))) {
        throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `items[${index}].spec.filename must be a bare filename`);
      }
      spec[field] = val;
    }
  }
  if (specSource.command !== undefined) {
    if (typeof specSource.command !== "string") {
      throw new HubLinkError("HUB_LINK_INVALID_COMMAND", 400, `items[${index}].spec.command must be a string`);
    }
    spec.command = assertSafeLinkCommand(specSource.command);
  }
  if (specSource.args !== undefined) {
    if (!Array.isArray(specSource.args) || !specSource.args.every(arg => typeof arg === "string")) {
      throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `items[${index}].spec.args must be an array of strings`);
    }
    spec.args = [...specSource.args];
  }
  if (specSource.cwd !== undefined) {
    if (typeof specSource.cwd !== "string") {
      throw new HubLinkError("HUB_LINK_INVALID_CWD", 400, `items[${index}].spec.cwd must be a string`);
    }
    spec.cwd = assertSafeAbsoluteCwd(specSource.cwd);
  }
  if (specSource.url !== undefined) {
    if (typeof specSource.url !== "string") {
      throw new HubLinkError("HUB_LINK_INVALID_URL", 400, `items[${index}].spec.url must be a string`);
    }
    spec.url = assertSafeHttpUrl(specSource.url);
  }
  if (env.length > 0) spec.env = env;
  if (headers.length > 0) spec.headers = headers;
  if (specSource.content !== undefined) {
    if (typeof specSource.content !== "string") {
      throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `items[${index}].spec.content must be a string`);
    }
    spec.content = specSource.content;
  }
  return spec;
}

function normalizeLinkItem(raw: unknown, index: number): HubLinkItem {
  if (!isPlainObject(raw)) {
    throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `items[${index}] must be an object`);
  }
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!kind || !name || CONTROL_CHAR_RE.test(kind) || CONTROL_CHAR_RE.test(name)) {
    throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `items[${index}] requires non-empty kind and name`);
  }
  if (raw.description !== undefined && raw.description !== null && typeof raw.description !== "string") {
    throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `items[${index}].description must be a string or null`);
  }
  const description = typeof raw.description === "string" ? raw.description : null;
  const hasNestedSpec = raw.spec !== undefined;
  const specSource = hasNestedSpec ? raw.spec : raw;
  if (!isPlainObject(specSource)) {
    throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `items[${index}].spec must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (hasNestedSpec ? !ALLOWED_ITEM_KEYS.has(key) : (!ALLOWED_ITEM_KEYS.has(key) && !ALLOWED_SPEC_KEYS.has(key))) {
      throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `unexpected key "${key}" on items[${index}]`);
    }
  }
  if (hasNestedSpec) {
    for (const key of Object.keys(specSource)) {
      if (!ALLOWED_SPEC_KEYS.has(key)) {
        throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `unexpected key "${key}" on items[${index}].spec`);
      }
    }
  }

  const env = validateLinkKeyNameList(specSource.env, "env");
  const headers = validateLinkKeyNameList(specSource.headers, "headers");
  const spec = normalizeLinkSpec(specSource, env, headers, index);

  if (kind === "mcp" && !spec.command && !spec.url) {
    throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `MCP item "${name}" must specify command or url`);
  }
  if ((kind === "skill" || kind === "prompt") && typeof spec.content !== "string") {
    throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `${kind} item "${name}" must specify string content`);
  }
  return { kind, name, description, spec: spec as HubLinkItemSpec };
}

export function parseHubImportLink(rawLink: string): ParsedHubImportLink {
  if (typeof rawLink !== "string") {
    throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, "import link must be a string");
  }
  const byteLength = Buffer.byteLength(rawLink, "utf8");
  if (byteLength === 0) {
    throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, "import link must not be empty");
  }
  if (byteLength > HUB_LINK_MAX_BYTES) {
    throw new HubLinkError("HUB_LINK_TOO_LARGE", 400, `import link exceeds ${HUB_LINK_MAX_BYTES} byte limit`);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawLink);
  } catch {
    throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, "import link is not a valid URL");
  }
  if (
    parsedUrl.protocol !== "ocx:"
    || parsedUrl.hostname !== "v1"
    || parsedUrl.pathname !== "/import"
    || parsedUrl.username !== ""
    || parsedUrl.password !== ""
    || parsedUrl.port !== ""
    || parsedUrl.hash !== ""
  ) {
    throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, "import link must use ocx://v1/import?data=<base64url>");
  }

  const paramKeys = [...parsedUrl.searchParams.keys()];
  if (paramKeys.length !== 1 || paramKeys[0] !== "data") {
    throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, "import link must contain exactly one data query parameter");
  }
  const encoded = parsedUrl.searchParams.get("data") ?? "";
  if (encoded.length === 0 || !BASE64URL_RE.test(encoded)) {
    throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, "data parameter must be non-empty base64url");
  }

  const decodedBuf = Buffer.from(encoded, "base64url");
  if (decodedBuf.toString("base64url") !== encoded) {
    throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, "data parameter is not canonical base64url");
  }
  if (decodedBuf.byteLength > HUB_LINK_MAX_BYTES) {
    throw new HubLinkError("HUB_LINK_TOO_LARGE", 400, `decoded import payload exceeds ${HUB_LINK_MAX_BYTES} byte limit`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(decodedBuf.toString("utf8"));
  } catch {
    throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, "decoded import payload is not valid JSON");
  }
  if (!isPlainObject(payload)) {
    throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, "import payload root must be a JSON object");
  }

  assertCleanPayloadTree(payload, "$");

  if (payload.schema !== HUB_LINK_SCHEMA_VERSION) {
    throw new HubLinkError("HUB_LINK_UNSUPPORTED_SCHEMA", 400, `unsupported import link schema (expected ${HUB_LINK_SCHEMA_VERSION})`);
  }
  for (const key of Object.keys(payload)) {
    if (key !== "schema" && key !== "items") {
      throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, `unexpected top-level key "${key}" in import payload`);
    }
  }
  if (!Array.isArray(payload.items) || payload.items.length === 0 || payload.items.length > HUB_LINK_MAX_ITEMS) {
    throw new HubLinkError("HUB_LINK_ITEM_COUNT", 400, `import link must contain between 1 and ${HUB_LINK_MAX_ITEMS} items`);
  }

  const items: HubLinkItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < payload.items.length; i += 1) {
    const item = normalizeLinkItem(payload.items[i], i);
    const dedupeKey = `${item.kind}\0${item.name}`;
    if (seen.has(dedupeKey)) {
      throw new HubLinkError("HUB_LINK_DUPLICATE_ITEM", 400, `duplicate item ${item.kind}/${item.name} in import link`);
    }
    seen.add(dedupeKey);
    items.push(item);
  }

  return {
    schema: HUB_LINK_SCHEMA_VERSION,
    items,
    byteLength,
    decodedByteLength: decodedBuf.byteLength,
  };
}
