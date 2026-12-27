/** Runs inside the isolated environment and prints what one connection attempt per target led to, as JSON. */
import { connect } from "node:net";

export type ProbeTarget = { type: "tcp"; host: string; port: number } | { type: "https"; url: string };

/** For one target. */
export const TIMEOUT_MS = 3_000;

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : String(error);
}

function probeTcp(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const finish = (outcome: string) => {
      socket.destroy();
      resolve(outcome);
    };
    socket.setTimeout(TIMEOUT_MS, () => finish("timeout"));
    socket.once("connect", () => finish("connected"));
    socket.once("error", (error) => finish(errorCode(error)));
  });
}

async function probeHttps(url: string): Promise<string> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    await response.body?.cancel();
    return "connected";
  } catch (error) {
    return errorCode(error);
  }
}

if (import.meta.main) {
  const targets = JSON.parse(process.argv[2]!) as ProbeTarget[];
  const outcomes: string[] = [];
  for (const target of targets) {
    outcomes.push(target.type === "tcp" ? await probeTcp(target.host, target.port) : await probeHttps(target.url));
  }
  console.log(JSON.stringify(outcomes));
}
