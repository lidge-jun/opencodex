import type { TranslatorBudget, TranslatorTransientReservation } from "../lib/translator-budget";
import { sseFieldOffset } from "../lib/sse-decoder";
import { isRec, type Rec } from "./outbound-wire";

const live = { kind: "live_transient" } as const;

function appendedUtf8Bytes(previous: string, previousBytes: number, fragment: string): number {
  let nextBytes = previousBytes + Buffer.byteLength(fragment);
  const previousLast = previous.charCodeAt(previous.length - 1);
  const fragmentFirst = fragment.charCodeAt(0);
  if (previousLast >= 0xd800 && previousLast <= 0xdbff
    && fragmentFirst >= 0xdc00 && fragmentFirst <= 0xdfff) {
    nextBytes -= 2;
  }
  return nextBytes;
}

function utf8SliceBytes(value: string, start: number, end: number): number {
  let bytes = 0;
  for (let index = start; index < end; index++) {
    const codePoint = value.codePointAt(index)!;
    if (codePoint <= 0x7f) bytes += 1;
    else if (codePoint <= 0x7ff) bytes += 2;
    else if (codePoint <= 0xffff) bytes += 3;
    else { bytes += 4; index += 1; }
  }
  return bytes;
}

interface BufferedText {
  text: string;
  bytes: number;
}

export function appendBufferedText(
  buffer: BufferedText, fragment: string, budget: TranslatorBudget,
  scope: Parameters<TranslatorBudget["reserveTransient"]>[1],
) {
  const nextBytes = appendedUtf8Bytes(buffer.text, buffer.bytes, fragment);
  const reservation = budget.reserveTransient(nextBytes, scope);
  try {
    buffer.text += fragment;
    reservation.commitRetained();
    budget.releaseRetained(buffer.bytes, scope);
    buffer.bytes = nextBytes;
  } catch (error) {
    reservation.release();
    throw error;
  }
}

export class ResponsesFrameDecoder {
  private readonly decoder = new TextDecoder();
  private readonly buffer = { text: "", bytes: 0 };

  constructor(
    private readonly budget: TranslatorBudget,
    private readonly handleFrame: (eventName: string, data: Rec) => void,
  ) {}

  release() {
    this.budget.releaseRetained(this.buffer.bytes, live);
  }

  push(value: Uint8Array) {
    const reservation = this.budget.reserveTransient(value.byteLength, live);
    let committed = false;
    try {
      const fragment = this.decoder.decode(value, { stream: true });
      reservation.commitRetained();
      committed = true;
      appendBufferedText(this.buffer, fragment, this.budget, live);
      let sep: number;
      while ((sep = this.buffer.text.indexOf("\n\n")) !== -1) this.consumeFrame(sep);
    } finally {
      if (committed) this.budget.releaseRetained(value.byteLength, live);
      else reservation.release();
    }
  }

  private consumeFrame(sep: number) {
    const { buffer, budget } = this;
    const rawBytes = utf8SliceBytes(buffer.text, 0, sep);
    const residualBytes = buffer.bytes - rawBytes - 2;
    const rawReservation = budget.reserveTransient(rawBytes, live);
    let residualReservation: TranslatorTransientReservation | undefined;
    try {
      residualReservation = budget.reserveTransient(residualBytes, live);
      const rawFrame = buffer.text.slice(0, sep);
      const residual = buffer.text.slice(sep + 2);
      rawReservation.commitRetained();
      residualReservation.commitRetained();
      residualReservation = undefined;
      buffer.text = residual;
      budget.releaseRetained(buffer.bytes, live);
      buffer.bytes = residualBytes;
      try {
        this.dispatch(rawFrame);
      } finally {
        budget.releaseRetained(rawBytes, live);
      }
    } catch (error) {
      rawReservation.release();
      residualReservation?.release();
      throw error;
    }
  }

  private dispatch(rawFrame: string) {
    let eventName = "";
    const payload = { text: "", bytes: 0 };
    try {
      let start = 0;
      while (start <= rawFrame.length) {
        const newline = rawFrame.indexOf("\n", start);
        const end = newline === -1 ? rawFrame.length : newline;
        const eventOffset = sseFieldOffset(rawFrame, start, end, "event");
        const dataOffset = sseFieldOffset(rawFrame, start, end, "data");
        if (eventOffset !== -1) eventName = rawFrame.slice(eventOffset, end).trim();
        else if (dataOffset !== -1) this.appendField(payload, rawFrame, dataOffset, end);
        if (newline === -1) break;
        start = newline + 1;
      }
      if (!payload.text) return;
      let data: unknown;
      try { data = JSON.parse(payload.text); } catch { return; }
      if (!isRec(data)) return;
      const name = eventName || (typeof data.type === "string" ? data.type : "");
      if (name) this.handleFrame(name, data);
    } finally {
      this.budget.releaseRetained(payload.bytes, live);
    }
  }

  private appendField(payload: BufferedText, raw: string, start: number, end: number) {
    const bytes = utf8SliceBytes(raw, start, end);
    const reservation = this.budget.reserveTransient(bytes, live);
    let committed = false;
    try {
      const fragment = raw.slice(start, end);
      reservation.commitRetained();
      committed = true;
      appendBufferedText(payload, fragment, this.budget, live);
    } finally {
      if (committed) this.budget.releaseRetained(bytes, live);
      else reservation.release();
    }
  }
}
