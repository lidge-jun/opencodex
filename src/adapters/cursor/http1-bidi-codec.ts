import { CURSOR_MAX_EFFECTIVE_CONNECT_PAYLOAD_BYTES } from "../../lib/translator-budget";
import { consumeConnectFrames } from "./framing";

const HEX = "0123456789abcdef";

/** Extract the single uncompressed Connect frame payload carried by HTTP/1.1 BidiAppend. */
export function extractHttp1AppendPayload(frameBytes: Uint8Array): Uint8Array {
  const decoded = consumeConnectFrames(frameBytes, CURSOR_MAX_EFFECTIVE_CONNECT_PAYLOAD_BYTES, 2);
  if (decoded.frames.length !== 1 || decoded.consumedBytes !== frameBytes.byteLength) {
    throw new Error("Cursor HTTP/1.1 append requires exactly one complete Connect frame");
  }
  const frame = decoded.frames[0]!;
  if (frame.flags !== 0) throw new Error(`Cursor HTTP/1.1 append does not support Connect flags ${frame.flags}`);
  return frame.payload;
}

function varintLength(value: bigint): number {
  let length = 1;
  for (let current = value; current >= 0x80n; current >>= 7n) length += 1;
  return length;
}

function writeVarint(target: Uint8Array, offset: number, value: bigint): number {
  let current = value;
  while (current >= 0x80n) {
    target[offset++] = Number(current & 0x7fn) | 0x80;
    current >>= 7n;
  }
  target[offset++] = Number(current);
  return offset;
}

function requestIdMessageBytes(requestId: string): Uint8Array {
  const value = new TextEncoder().encode(requestId);
  const message = new Uint8Array(1 + varintLength(BigInt(value.byteLength)) + value.byteLength);
  let offset = 0;
  message[offset++] = 0x0a; // field 1, string request_id
  offset = writeVarint(message, offset, BigInt(value.byteLength));
  message.set(value, offset);
  return message;
}

/** Exact encoded size of Cursor's aiserver.v1.BidiAppendRequest hex fallback shape. */
export function cursorBidiAppendRequestSize(payloadBytes: number, requestId: string, seqno: bigint): number {
  const hexBytes = payloadBytes * 2;
  const requestIdBytes = requestIdMessageBytes(requestId).byteLength;
  return (hexBytes > 0 ? 1 + varintLength(BigInt(hexBytes)) + hexBytes : 0)
    + 1 + varintLength(BigInt(requestIdBytes)) + requestIdBytes
    + (seqno > 0n ? 1 + varintLength(seqno) : 0);
}

/** Encode the compatibility request used by Cursor when HTTP/2 is disabled. */
export function encodeCursorBidiAppendRequest(
  payload: Uint8Array,
  requestId: string,
  seqno: bigint,
): Uint8Array {
  const requestIdBytes = requestIdMessageBytes(requestId);
  const output = new Uint8Array(cursorBidiAppendRequestSize(payload.byteLength, requestId, seqno));
  let offset = 0;
  if (payload.byteLength > 0) {
    const hexBytes = payload.byteLength * 2;
    output[offset++] = 0x0a; // field 1, string data
    offset = writeVarint(output, offset, BigInt(hexBytes));
    for (const byte of payload) {
      output[offset++] = HEX.charCodeAt(byte >>> 4);
      output[offset++] = HEX.charCodeAt(byte & 0x0f);
    }
  }
  output[offset++] = 0x12; // field 2, BidiRequestId request_id
  offset = writeVarint(output, offset, BigInt(requestIdBytes.byteLength));
  output.set(requestIdBytes, offset);
  offset += requestIdBytes.byteLength;
  if (seqno > 0n) {
    output[offset++] = 0x18; // field 3, int64 append_seqno
    offset = writeVarint(output, offset, seqno);
  }
  return output;
}
