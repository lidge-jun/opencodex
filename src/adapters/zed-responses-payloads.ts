import { decodeServerSentEvents, SseEncodingError } from "../lib/sse-decoder";
import type { TranslatorBudget } from "../lib/translator-budget";

const keepalives = new Set<string | undefined>([undefined, "ping", "keepalive"]);

function readFrame(data: string): unknown {
  const text = data.trim();
  if (!text || text === "[DONE]") return null;
  try { return JSON.parse(text); } catch { return undefined; }
}

export async function* responsesPayloads(body: ReadableStream<Uint8Array>, budget: TranslatorBudget, onMalformed?: () => void): AsyncGenerator<Record<string, unknown>> {
  try {
    for await (const { event, data } of decodeServerSentEvents(body, { translatorBudget: budget, strictFrames: onMalformed !== undefined })) {
      const payload = readFrame(data);
      if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
        const row = payload as Record<string, unknown>;
        yield onMalformed && (event === "error" || row.type === undefined) ? { ...row, type: event } : row;
      } else if (onMalformed && (payload !== null || !keepalives.has(event))) {
        onMalformed();
        return;
      }
    }
  } catch (error) {
    if (!onMalformed || !(error instanceof SseEncodingError)) throw error;
    onMalformed();
  }
}
