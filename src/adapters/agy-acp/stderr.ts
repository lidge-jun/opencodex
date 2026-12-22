/** Bounded, content-free recognition of known agy harness and recovery stderr failures. */
import { classifyAgyStderrLine, isCorruptedThinkingSignatureText } from "./recovery";

const LIMIT = 32 * 1024;
const HARNESS_FAILURE = /^[IWEF]\d{4} \d{2}:\d{2}:\d{2}\.\d+ +\d+ (?:local_connection\.py:\d+\] harness stderr: Agent run failed:|server\.py:\d+\] (?:Failed to rebuild agent for session |Agent connection lost for session ))/;

export type AgyStderrFailureAction = "fail" | "fail_and_retire";

export function createHarnessFailureScanner(onFailure: (action: AgyStderrFailureAction) => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  let size = 0;
  let dropping = false;
  return chunk => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      if (!dropping && size + part.length <= LIMIT) {
        parts.push(Buffer.from(part));
        size += part.length;
      } else {
        parts = [];
        size = 0;
        dropping = true;
      }
      if (newline < 0) break;
      if (!dropping) {
        const line = Buffer.concat(parts, size).toString("utf8");
        if (HARNESS_FAILURE.test(line)) {
          onFailure(isCorruptedThinkingSignatureText(line) ? "fail_and_retire" : "fail");
        } else {
          const directive = classifyAgyStderrLine(line);
          if (directive !== "ignore") onFailure(directive);
        }
      }
      parts = [];
      size = 0;
      dropping = false;
      start = newline + 1;
    }
  };
}
