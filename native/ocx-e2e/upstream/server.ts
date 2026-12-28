import { startUpstreamServer } from "../sim/server";
import type { ReadyPayload } from "./types";

export { startUpstreamServer };

function parseCliPort(argv: string[]): number {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--port") {
      const next = argv[i + 1];
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`invalid --port value: ${String(next)}`);
      }
      return parsed;
    }
    if (arg.startsWith("--port=")) {
      const parsed = Number(arg.slice("--port=".length));
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`invalid --port value: ${arg}`);
      }
      return parsed;
    }
  }
  return 0;
}

if (import.meta.main) {
  const port = parseCliPort(process.argv.slice(2));
  const handle = await startUpstreamServer({ port });

  const ready: ReadyPayload = { port: handle.port, baseUrl: handle.baseUrl };
  process.stdout.write(`READY ${JSON.stringify(ready)}\n`);

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle.close().finally(() => {
      process.exit(0);
    });
  };

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
