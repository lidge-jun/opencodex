import { MAX_ACP_LINE_BYTES, MAX_ACP_TOTAL_BYTES } from "../adapters/agy-acp/acp";

export function createAcpStream(
  isSettled: () => boolean,
  handleFrame: (raw: unknown) => void,
  finish: (kind: "failed", code: string, message: string) => void,
) {
  let sawFrame = false;
  let totalBytes = 0;
  let lineParts: string[] = [];
  let lineBytes = 0;

  const lineLimit = (): void => finish("failed", "agy_acp_protocol", "Antigravity CLI output line exceeded the frame limit.");

  const flushTail = (segment = ""): void => {
    const rawLine = lineParts.length ? lineParts.join("") + segment : segment;
    lineParts = [];
    lineBytes = 0;
    if (Buffer.byteLength(rawLine, "utf8") > MAX_ACP_LINE_BYTES) return lineLimit();
    const line = rawLine.trim();
    if (!line || isSettled()) return;
    let parsedFrame: unknown;
    try {
      parsedFrame = JSON.parse(line);
    } catch {
      if (sawFrame || line.startsWith("{")) {
        finish("failed", "agy_acp_protocol", "Antigravity CLI emitted a malformed ACP frame.");
      }
      return;
    }
    sawFrame = true;
    try {
      handleFrame(parsedFrame);
    } catch {
      finish("failed", "agy_acp_protocol", "Antigravity CLI frame handling failed.");
    }
  };

  const push = (chunk: string): void => {
    if (isSettled()) return;
    totalBytes += Buffer.byteLength(chunk, "utf8");
    if (totalBytes > MAX_ACP_TOTAL_BYTES) {
      finish("failed", "agy_acp_output_limit", "Antigravity CLI stdout exceeded the per-task byte limit.");
      return;
    }
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf("\n", start);
      const segment = nl < 0 ? chunk.slice(start) : chunk.slice(start, nl);
      lineBytes += Buffer.byteLength(segment, "utf8");
      if (lineBytes > MAX_ACP_LINE_BYTES) return lineLimit();
      if (nl < 0) {
        lineParts.push(segment);
        return;
      }
      start = nl + 1;
      flushTail(segment);
      if (isSettled()) return;
    }
  };

  return { push, flushTail };
}
