import { describe, expect, test } from "bun:test";
import { createHarnessFailureScanner } from "../../src/adapters/agy-acp/stderr";

describe("ACP harness stderr scanner", () => {
  const lines = ["local_connection.py:42] harness stderr: Agent run failed:", "server.py:12] Failed to rebuild agent for session ", "server.py:17] Agent connection lost for session "];
  test("recognizes each glog shape and severity across chunks", () => {
    for (const level of "IWEF") for (const line of lines) {
      let hits = 0;
      const scan = createHarnessFailureScanner(() => hits++);
      const text = `${level}1234 12:34:56.789  123 ${line}private\n`;
      for (const char of text) scan(Buffer.from(char));
      expect(hits).toBe(1);
    }
  });
  test("rejects prose and drops overlong lines, resuming at newline", () => {
    let hits = 0;
    const scan = createHarnessFailureScanner(() => hits++);
    scan(Buffer.from(`prose I1234 12:34:56.789 1 ${lines[0]}\n`));
    scan(Buffer.from(`I1234 12:34:56.789 1 ${lines[0]}${"x".repeat(32768)}\n`));
    expect(hits).toBe(0);
    scan(Buffer.from(`W1234 12:34:56.789 1 ${lines[1]}private\n`));
    expect(hits).toBe(1);
  });
});
