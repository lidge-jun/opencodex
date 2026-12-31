import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "./remove-tree";
import { fixturePath, repoRoot } from "./repo-root";

type AdvisorMcpFrame = {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: { progressToken?: string };
  result?: { content?: Array<{ text: string }> };
};
export const clientInfo = { name: "advisor-stdio-test", version: "1.0.0" };
export const modernMetadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": clientInfo,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const listen = JSON.stringify({
  jsonrpc: "2.0", id: 11, method: "subscriptions/listen",
  params: { _meta: modernMetadata, notifications: { toolsListChanged: true } },
}) + "\n";

type Scenario = "consult" | "eof" | "repeat" | "signal";
function spawnHost(home: string, scenario: Scenario, mode: string, timeout: number) {
  return Bun.spawn([process.execPath, "--no-env-file", fixturePath("advisor-stdio-host.mjs"), scenario, mode], {
    cwd: repoRoot(),
    env: { ...process.env, OPENCODEX_HOME: home, OPENCODEX_ADMIN_AUTH_TOKEN: "" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe", lazy: scenario === "signal", timeout, killSignal: "SIGKILL",
  });
}

type Host = ReturnType<typeof spawnHost>;
export async function withAdvisorHost<T>(
  scenario: Scenario, mode: string, timeout: number,
  run: (child: Host, subscribe: () => Promise<void>) => Promise<T>,
) {
  const home = mkdtempSync(join(tmpdir(), "ocx-advisor-stdio-"));
  try {
    const child = spawnHost(home, scenario, mode, timeout);
    try {
      return await run(child, async () => {
        child.stdin.write(listen);
        await child.stdin.flush();
      });
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      if (scenario === "signal" && mode !== "draining") await child.stdout.cancel();
    }
  } finally {
    removeTreeWithRetry(home);
  }
}

export async function* readLines(stream: ReadableStream<Uint8Array>) {
  let buffer = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop()!;
    yield* lines;
  }
  if (buffer) throw new Error("Incomplete Advisor stdio line");
}

export function advisorClient(child: Host, version: string) {
  const stderr = child.stderr.text();
  const lines = readLines(child.stdout);
  const frames: AdvisorMcpFrame[] = [];
  async function readFrame() {
    const next = await lines.next();
    if (next.done) return;
    const frame: AdvisorMcpFrame = JSON.parse(next.value);
    if (frame.jsonrpc !== "2.0") throw new Error("Expected JSON-RPC 2.0");
    frames.push(frame);
    return frame;
  }
  async function receive(matches: (frame: AdvisorMcpFrame) => boolean): Promise<AdvisorMcpFrame> {
    let frame = frames.find(matches);
    while (!frame) {
      const next = await readFrame();
      if (!next) throw new Error(`Advisor MCP stopped before the expected frame (exit ${await child.exited}): ${await stderr}`);
      if (matches(next)) frame = next;
    }
    return frame;
  }
  function send(method: string, params: Record<string, unknown> = {}, id?: number) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    child.stdin.flush();
  }
  const modern = version === "2026-07-28";
  const metadata = modern ? modernMetadata : {};
  const reply = (id: number) => receive(frame => frame.id === id);
  const progress = (token: string) => receive(frame => frame.method === "notifications/progress" && frame.params?.progressToken === token);
  function call(id: number, args: Record<string, unknown>, progressToken?: string) {
    send("tools/call", {
      name: "consult_advisor", arguments: args,
      _meta: { ...metadata, ...(progressToken === undefined ? {} : { progressToken }) },
    }, id);
  }
  async function close(stream: "stdin" | "stdout") {
    if (stream === "stdout") {
      // Keep stdin open so a failed progress write is the only shutdown trigger.
      await lines.return(undefined);
    } else {
      child.stdin.end();
      while (await readFrame()) { /* collect final frames before EOF */ }
    }
    return { status: await child.exited, diagnostics: await stderr, frames };
  }
  return { send, call, reply, progress, modern, metadata, readFrame, close };
}
