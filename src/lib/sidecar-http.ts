import type { SidecarOutcome } from "../web-search/executor";
import { redactSecretString } from "./redact";
import { applyUpstreamRecoveryInit, fetchWithResetRetry } from "./upstream-retry";
import { cancelBodyOnAbort, signalWithTimeout } from "./abort";
import { readBoundedResponseBytes } from "./bounded-body";
import { sidecarEnter } from "./sidecar-tracker";
import { MAX_SIDECAR_RESPONSE_BYTES, type WebSearchSource } from "../web-search/parse";
import { safePrefix } from "../web-search/format-result";

function isRec(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

interface RankedSearch {
  name: "exa sidecar" | "ollama web-search";
  label: string;
  apiKey: string;
  endpoint: string;
  headers: Record<string, string>;
  body: object;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  map: (payload: unknown) => SidecarOutcome;
}

export async function postSearchJson(request: RankedSearch): Promise<SidecarOutcome> {
  const { name, label, apiKey, endpoint, headers, body, timeoutMs, abortSignal } = request;
  const mask = name === "exa sidecar" ? "[redacted-exa-key]" : "[redacted-provider-key]";
  const scrub = (s: string) => redactSecretString(s.split(apiKey).join(mask));
  const linkedSignal = signalWithTimeout(timeoutMs, abortSignal);
  const sidecarExit = sidecarEnter("web-search");
  const t0 = Date.now();
  try {
    const res = await fetchWithResetRetry(
      recovery => fetch(endpoint, applyUpstreamRecoveryInit({
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: linkedSignal.signal,
        redirect: "manual",
      }, recovery)),
      { replaySafe: true, abortSignal: linkedSignal.signal, label },
    );
    const detachBodyGuard = cancelBodyOnAbort(res.body, linkedSignal.signal);
    try {
      let bounded: Awaited<ReturnType<typeof readBoundedResponseBytes>> | null = null;
      try {
        bounded = await readBoundedResponseBytes(res, {
          maxBytes: MAX_SIDECAR_RESPONSE_BYTES,
          signal: linkedSignal.signal,
        });
      } catch {
        const reason = linkedSignal.signal.reason;
        if (linkedSignal.signal.aborted && reason instanceof Error && reason.name === "TimeoutError") {
          throw reason;
        }
      }
      if (bounded?.oversized) {
        const prefix = res.ok ? `${name} response` : `${name} HTTP ${res.status} response`;
        return { text: "", sources: [], error: `${prefix} exceeded byte bound` };
      }
      const text = bounded ? new TextDecoder().decode(bounded.bytes) : "";
      if (!res.ok) {
        // Scrub BEFORE truncating: slicing first can cut the literal key at the
        // boundary, leaving an unscrubbable key prefix in the surviving text.
        return { text: "", sources: [], error: `${name} HTTP ${res.status}: ${scrub(text).slice(0, 200)}` };
      }
      let payload: unknown = null;
      try {
        payload = JSON.parse(text);
      } catch {
        // The mapper owns the stable malformed/empty JSON outcome.
      }
      return request.map(payload);
    } finally {
      detachBodyGuard();
    }
  } catch (e) {
    const kind = e instanceof Error && e.name === "TimeoutError" ? "timeout" : "connect_error";
    const logName = name === "exa sidecar" ? name : "ollama bridge";
    console.warn(`[web-search] ${logName} ${kind} (${Date.now() - t0}ms)`);
    return { text: "", sources: [], error: scrub(e instanceof Error ? e.message : String(e)) };
  } finally {
    sidecarExit();
    linkedSignal.cleanup();
  }
}

export function rankedResults(payload: unknown, name: RankedSearch["name"], maxChars: number): SidecarOutcome {
  if (!isRec(payload) || !Array.isArray(payload.results)) {
    return { text: "", sources: [], error: `${name} returned a non-JSON or shapeless body` };
  }
  const sources: WebSearchSource[] = [];
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const result of payload.results) {
    if (!isRec(result) || typeof result.url !== "string" || result.url.length === 0) continue;
    if (seen.has(result.url)) continue;
    seen.add(result.url);
    const title = typeof result.title === "string" && result.title.length > 0 ? result.title : result.url;
    sources.push({ url: result.url, ...(title !== result.url ? { title } : {}) });
    const raw = name === "exa sidecar" ? result.text : result.content;
    const snippet = typeof raw === "string" ? safePrefix(raw.trim(), maxChars) : "";
    const dated = name === "exa sidecar" && typeof result.publishedDate === "string" ? ` (${result.publishedDate.slice(0, 10)})` : "";
    lines.push(`- ${title}${dated}: ${snippet || "(no excerpt)"} [${result.url}]`);
  }
  if (lines.length === 0) return { text: "", sources: [], error: `${name} returned no results` };
  return { text: `Search results:\n${lines.join("\n")}`, sources };
}
