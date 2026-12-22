/**
 * Answers for reads of the request-history index while it cannot serve them.
 *
 * A large ledger takes a while to index after an upgrade or a long break. A request waits for a
 * short build, but for a long one it says how far the build is instead of hanging.
 */
import type { OcxConfig } from "../../types";
import {
  openRequestHistoryIndex,
  requestHistoryBuildProgress,
  RequestHistoryIndexBusyError,
  RequestHistoryIndexClosedError,
  RequestHistoryRowsUnavailableError,
} from "../../routing/history/indexer";
import { formatBytes } from "../../routing/history/index-files";
import { jsonResponse } from "../auth-cors";

const DEFAULT_WAIT_MS = 5_000;
let waitMs = DEFAULT_WAIT_MS;

/** Test seam: how long a request waits for a running build; `undefined` restores the default. */
export function setHistoryBuildWaitMsForTests(ms: number | undefined): void {
  waitMs = ms ?? DEFAULT_WAIT_MS;
}

function unavailable(
  code: string, message: string, req: Request, config: OcxConfig, extra: Record<string, unknown> = {},
): Response {
  const response = jsonResponse({ error: { code, message, ...extra } }, 503, req, config);
  response.headers.set("Retry-After", "5");
  return response;
}

function buildingResponse(progress: { bytesRead: number; bytesTotal: number }, req: Request, config: OcxConfig): Response {
  const { bytesRead, bytesTotal } = progress;
  // The indexes are created after the last byte is read, so a running build never says 100%.
  const percent = bytesTotal > 0 ? Math.min(99, Math.floor((bytesRead / bytesTotal) * 100)) : 0;
  return unavailable(
    "request_history_building",
    `Request history is being indexed in the background: ${percent}% of ${formatBytes(bytesTotal)} read. Try again shortly.`,
    req, config, { progress: { percent, bytesRead, bytesTotal } },
  );
}

/**
 * Run a history read and map the states in which no answer exists yet to 503.
 *
 * `read` validates its request and then awaits `ready` before it touches any history. A caller that was
 * told to come back is dropped there, so polling during a long build does not leave a queue of
 * reads that all run when the build ends.
 */
export async function historyResponse<T extends Response | null>(
  read: (ready: () => Promise<void>) => Promise<T>, req: Request, config: OcxConfig,
): Promise<T | Response> {
  let answered = false;
  const ready = async (): Promise<void> => {
    await openRequestHistoryIndex();
    if (answered) throw new Error("the caller already got the build progress");
  };
  const pending = read(ready).catch((error: unknown): Response => {
    if (error instanceof RequestHistoryIndexBusyError
      || error instanceof RequestHistoryIndexClosedError
      || error instanceof RequestHistoryRowsUnavailableError) {
      return unavailable(error.code, error.message, req, config);
    }
    throw error;
  });
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), waitMs); });
    try {
      const settled = await Promise.race([pending, timeout]);
      if (settled !== "timeout") return settled;
    } finally {
      clearTimeout(timer);
    }
    const progress = requestHistoryBuildProgress();
    if (progress) {
      // The build goes on without this reader, which ends at `ready`.
      answered = true;
      void pending.catch(() => undefined);
      return buildingResponse(progress, req, config);
    }
  }
}
