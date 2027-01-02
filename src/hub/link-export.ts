import { readHubSecretsFile } from "./secrets";
import {
  HUB_LINK_MAX_BYTES,
  HUB_LINK_MAX_ITEMS,
  HUB_LINK_PREFIX,
  HUB_LINK_SCHEMA_VERSION,
  HubLinkError,
  assertSafeAbsoluteCwd,
  assertSafeHttpUrl,
  assertSafeLinkCommand,
  parseHubImportLink,
  validateLinkKeyNameList,
  type HubLinkItem,
  type HubLinkItemSpec,
} from "./link-parser";
import { canonicalHubJson } from "./store";
import { HubSecretLeakError, type HubItemRecord } from "./types";

const HUB_SECRET_REF_RE = /hubsec_[0-9a-f]{32}/i;

export interface ExportHubLinkOptions {
  readonly homeDir?: string;
  readonly knownSecretValues?: readonly string[];
}

export interface HubLinkExportResult {
  readonly schema: 1;
  readonly link: string;
  readonly items: readonly HubLinkItem[];
  readonly byteLength: number;
  readonly decodedByteLength: number;
  readonly strippedSecretCount: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function collectKeyNames(spec: Record<string, unknown>, field: "env" | "headers"): {
  readonly keys: string[];
  readonly strippedCount: number;
} {
  const listKey = field === "env" ? "envKeys" : "headerKeys";
  const refKey = field === "env" ? "envSecretRefs" : "headerSecretRefs";
  const names = new Set<string>();
  let strippedCount = 0;

  if (Array.isArray(spec[listKey])) {
    for (const entry of spec[listKey] as unknown[]) {
      if (typeof entry === "string" && entry.trim().length > 0) names.add(entry.trim());
    }
  }
  if (isPlainObject(spec[refKey])) {
    const refKeys = Object.keys(spec[refKey] as Record<string, unknown>);
    strippedCount += refKeys.length;
    for (const key of refKeys) {
      if (key.trim().length > 0) names.add(key.trim());
    }
  }
  if (Array.isArray(spec[field])) {
    for (const entry of spec[field] as unknown[]) {
      if (typeof entry === "string" && entry.trim().length > 0) names.add(entry.trim());
    }
  } else if (isPlainObject(spec[field])) {
    const entries = Object.entries(spec[field] as Record<string, unknown>);
    for (const [key, val] of entries) {
      if (key.trim().length > 0) names.add(key.trim());
      if (typeof val === "string" && val.length > 0) strippedCount += 1;
    }
  }
  if (field === "headers" && isPlainObject(spec.http_headers)) {
    for (const [key, val] of Object.entries(spec.http_headers as Record<string, unknown>)) {
      if (key.trim().length > 0) names.add(key.trim());
      if (typeof val === "string" && val.length > 0) strippedCount += 1;
    }
  }

  return {
    keys: validateLinkKeyNameList([...names].sort(), field),
    strippedCount,
  };
}

function sanitizeItemForExport(item: HubItemRecord): {
  readonly linkItem: HubLinkItem;
  readonly strippedSecretCount: number;
} {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(item.specJson) as unknown;
    if (isPlainObject(raw)) parsed = raw;
  } catch {
    throw new HubLinkError("HUB_LINK_INVALID_ITEM", 400, `hub_item ${item.id} has invalid spec_json`);
  }

  const envResult = collectKeyNames(parsed, "env");
  const headerResult = collectKeyNames(parsed, "headers");
  const strippedSecretCount = Math.max(
    item.secretRefs.length,
    envResult.strippedCount + headerResult.strippedCount,
  );

  const spec: Record<string, unknown> = {};
  if (typeof parsed.transport === "string" && parsed.transport.trim().length > 0) {
    spec.transport = parsed.transport.trim();
  }
  if (typeof parsed.command === "string" && parsed.command.trim().length > 0) {
    spec.command = assertSafeLinkCommand(parsed.command);
  }
  if (Array.isArray(parsed.args)) {
    const args = parsed.args.filter((arg): arg is string => typeof arg === "string");
    if (args.length > 0) spec.args = args;
  }
  if (typeof parsed.cwd === "string" && parsed.cwd.trim().length > 0) {
    spec.cwd = assertSafeAbsoluteCwd(parsed.cwd.trim());
  }
  if (typeof parsed.url === "string" && parsed.url.trim().length > 0) {
    spec.url = assertSafeHttpUrl(parsed.url.trim());
  }
  if (envResult.keys.length > 0) spec.env = envResult.keys;
  if (headerResult.keys.length > 0) spec.headers = headerResult.keys;
  if (typeof parsed.format === "string" && parsed.format.trim().length > 0) {
    spec.format = parsed.format.trim();
  }
  if (typeof parsed.filename === "string" && parsed.filename.trim().length > 0) {
    spec.filename = parsed.filename.trim();
  }
  if (typeof parsed.content === "string") {
    spec.content = parsed.content;
  }

  const linkItem: HubLinkItem = {
    kind: item.kind,
    name: item.name,
    description: item.description,
    spec: spec as HubLinkItemSpec,
  };
  return { linkItem, strippedSecretCount };
}

function collectSecretValuesToGuard(
  items: readonly HubItemRecord[],
  options: ExportHubLinkOptions,
): string[] {
  const values = new Set<string>();
  for (const secret of options.knownSecretValues ?? []) {
    if (secret.length > 0) values.add(secret);
  }
  if (options.homeDir) {
    try {
      const doc = readHubSecretsFile(options.homeDir);
      for (const item of items) {
        for (const ref of item.secretRefs) {
          const entry = doc.entries[ref];
          if (entry && entry.value.length > 0) values.add(entry.value);
        }
      }
    } catch {
      /* read-only defense-in-depth; corrupt or missing secret file does not block key-only export */
    }
  }
  return [...values];
}

function assertZeroSecretLeak(
  jsonText: string,
  link: string,
  secretValues: readonly string[],
): void {
  if (HUB_SECRET_REF_RE.test(jsonText) || HUB_SECRET_REF_RE.test(link)) {
    throw new HubSecretLeakError();
  }
  for (const secret of secretValues) {
    const escaped = JSON.stringify(secret).slice(1, -1);
    const b64 = Buffer.from(secret, "utf8").toString("base64url");
    if (
      jsonText.includes(secret)
      || jsonText.includes(escaped)
      || link.includes(secret)
      || (b64.length >= 8 && link.includes(b64))
    ) {
      throw new HubSecretLeakError();
    }
  }
}

export function exportHubItemsToLink(
  items: readonly HubItemRecord[],
  options: ExportHubLinkOptions = {},
): HubLinkExportResult {
  if (items.length === 0 || items.length > HUB_LINK_MAX_ITEMS) {
    throw new HubLinkError(
      "HUB_LINK_ITEM_COUNT",
      400,
      `export link must contain between 1 and ${HUB_LINK_MAX_ITEMS} items`,
    );
  }

  const sanitizedItems: HubLinkItem[] = [];
  let strippedSecretCount = 0;
  for (const item of items) {
    const sanitized = sanitizeItemForExport(item);
    sanitizedItems.push(sanitized.linkItem);
    strippedSecretCount += sanitized.strippedSecretCount;
  }

  const payload = {
    schema: HUB_LINK_SCHEMA_VERSION,
    items: sanitizedItems,
  };
  const jsonText = canonicalHubJson(payload);
  const decodedByteLength = Buffer.byteLength(jsonText, "utf8");
  if (decodedByteLength > HUB_LINK_MAX_BYTES) {
    throw new HubLinkError(
      "HUB_LINK_TOO_LARGE",
      400,
      `exported payload exceeds ${HUB_LINK_MAX_BYTES} byte limit`,
    );
  }

  const encoded = Buffer.from(jsonText, "utf8").toString("base64url");
  const link = `${HUB_LINK_PREFIX}?data=${encoded}`;
  const byteLength = Buffer.byteLength(link, "utf8");
  if (byteLength > HUB_LINK_MAX_BYTES) {
    throw new HubLinkError(
      "HUB_LINK_TOO_LARGE",
      400,
      `exported link exceeds ${HUB_LINK_MAX_BYTES} byte limit`,
    );
  }

  const secretValues = collectSecretValuesToGuard(items, options);
  assertZeroSecretLeak(jsonText, link, secretValues);
  parseHubImportLink(link);

  return {
    schema: HUB_LINK_SCHEMA_VERSION,
    link,
    items: sanitizedItems,
    byteLength,
    decodedByteLength,
    strippedSecretCount,
  };
}
