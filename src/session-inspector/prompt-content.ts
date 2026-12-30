import { REDACTED_SECRET, SENSITIVE_KEY_PATTERN, redactSecretString } from "../lib/redact";

const MAX_BLOCK_TEXT_CHARS = 256_000;
const MAX_RAW_DATA_CHARS = 64_000;
const PREVIEW_MAX_CHARS = 120;

export type Rec = Record<string, unknown>;

export function isRec(value: unknown): value is Rec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sanitizeText(text: string, redact: boolean): { text: string; truncated: boolean } {
  const safe = redact ? redactSecretString(text) : text;
  if (safe.length <= MAX_BLOCK_TEXT_CHARS) return { text: safe, truncated: false };
  return {
    text: `${safe.slice(0, MAX_BLOCK_TEXT_CHARS)}\n… [truncated ${safe.length - MAX_BLOCK_TEXT_CHARS} chars]`,
    truncated: true,
  };
}

export function makePreview(text: string | undefined, fallback: string): string {
  if (!text) return fallback;
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith("```"));
  // Prefer the first substantive line over XML metadata wrappers (e.g. `<acp ...>m00001</acp>`).
  const line = lines.find(l => !/^<[\w:-]+(?:\s[^>]*)?>.*<\/[\w:-]+>$/.test(l) && !/^<\/?[\w:-]+(?:\s[^>]*)?>$/.test(l))
    ?? lines[0]
    ?? "";
  if (!line) return fallback;
  const clean = line.replace(/^#+\s*/, "").replace(/\s+/g, " ");
  return clean.length > PREVIEW_MAX_CHARS ? `${clean.slice(0, PREVIEW_MAX_CHARS - 1)}…` : clean;
}

export function summarizeMediaBlock(block: Rec): string {
  if (isRec(block.source)) {
    const mediaType = typeof block.source.media_type === "string" ? block.source.media_type : "binary";
    const data = typeof block.source.data === "string" ? block.source.data : undefined;
    const kb = data ? Math.max(1, Math.round((data.length * 0.75) / 1024)) : undefined;
    const url = typeof block.source.url === "string" ? block.source.url : undefined;
    if (url) return `[${String(block.type ?? "image")}: ${mediaType} (${url.slice(0, 80)})]`;
    return `[${String(block.type ?? "image")}: ${mediaType}${kb ? `, ~${kb} KB` : ""}]`;
  }
  const url = isRec(block.image_url) ? block.image_url.url : block.image_url;
  if (typeof url === "string") {
    if (url.startsWith("data:")) {
      const mime = url.slice(5, url.indexOf(";")) || "image";
      const kb = Math.max(1, Math.round((url.length * 0.75) / 1024));
      return `[Image: ${mime}, ~${kb} KB]`;
    }
    return `[Image: ${url.slice(0, 96)}]`;
  }
  if (isRec(block.inlineData)) {
    const mime = typeof block.inlineData.mimeType === "string" ? block.inlineData.mimeType : "binary";
    const data = typeof block.inlineData.data === "string" ? block.inlineData.data : "";
    const kb = data ? Math.max(1, Math.round((data.length * 0.75) / 1024)) : undefined;
    return `[Media: ${mime}${kb ? `, ~${kb} KB` : ""}]`;
  }
  return `[${String(block.type ?? "media")}]`;
}

export function stripLargeBase64(value: unknown, redact: boolean, depth = 0): unknown {
  if (depth > 8) return "[…]";
  if (typeof value === "string") {
    if (value.startsWith("data:") && value.length > 512) {
      const mime = value.slice(5, value.indexOf(";")) || "binary";
      return `[data-uri: ${mime}, ~${Math.max(1, Math.round((value.length * 0.75) / 1024))} KB]`;
    }
    // Redact the whole value first: a credential cut by the limit no longer matches its pattern.
    const safe = redact ? redactSecretString(value) : value;
    if (safe.length <= MAX_RAW_DATA_CHARS) return safe;
    return `${safe.slice(0, MAX_RAW_DATA_CHARS)}… [truncated ${safe.length - MAX_RAW_DATA_CHARS} chars]`;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 200).map(item => stripLargeBase64(item, redact, depth + 1));
  const rec = value as Rec;
  const out: Rec = {};
  for (const [k, v] of Object.entries(rec)) {
    if (redact && SENSITIVE_KEY_PATTERN.test(k) && typeof v === "string") {
      out[k] = REDACTED_SECRET;
    } else if ((k === "data" || k === "encrypted_content" || k === "signature") && typeof v === "string" && v.length > 256) {
      out[k] = `[${k}: ${v.length} chars]`;
    } else {
      out[k] = stripLargeBase64(v, redact, depth + 1);
    }
  }
  return out;
}

export function safeJsonPretty(value: unknown, redact: boolean): string {
  try {
    const cleaned = stripLargeBase64(value, redact);
    const json = typeof cleaned === "string" ? cleaned : JSON.stringify(cleaned, null, 2);
    return sanitizeText(json ?? "", redact).text;
  } catch {
    return String(value);
  }
}
