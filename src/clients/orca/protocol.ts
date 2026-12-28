import { Transform } from "node:stream";
import { CODEX_CAPACITY_MAX_QUOTA_AGE_MS } from "../../codex/quota-types";
import type { CodexCapacityAggregation, CodexCapacityWindowAggregation } from "../../providers/codex-capacity";

export type QuotaReport = { provider?: string; source?: string; aggregation?: CodexCapacityAggregation };

export function codexCapacity(data: { reports?: QuotaReport[] }): CodexCapacityAggregation | undefined {
  const report = Array.isArray(data?.reports) && data.reports.find(r => r?.provider === "openai" && r.source === "chatgpt:wham");
  if (!report) return;
  const a = report.aggregation;
  if (a?.kind === "capacity-weighted-v1" && a.scope === "routable-known" && a.presentation === "aggregate") return a;
}

function fresh(w: CodexCapacityWindowAggregation | undefined, now: number): w is CodexCapacityWindowAggregation {
  return !!w && Number.isInteger(w.includedAccounts) && w.includedAccounts > 0
    && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100
    && Number.isFinite(w.updatedAt) && w.updatedAt <= now && now - w.updatedAt <= CODEX_CAPACITY_MAX_QUOTA_AGE_MS;
}

// Only change the two display windows in Orca's dedicated, successful usage
// response. Do not forge a response to an error, a credit operation or a chat.
// nextRecoveryAt is a partial recovery of the pool, not a common reset time.
export function projectUsage(line: string, id: string | number, capacity: CodexCapacityAggregation, now = Date.now()): string {
  let rpc;
  try { rpc = JSON.parse(line); } catch { return line; }
  if (rpc?.id !== id || rpc.error || rpc.method || !rpc.result?.rateLimits) return line;
  let changed = false;
  for (const limit of [rpc.result.rateLimits, rpc.result.rateLimitsByLimitId?.codex]) {
    if (!limit || (limit.limitId != null && limit.limitId !== "codex")) continue;
    for (const window of [limit.primary, limit.secondary]) {
      if (!Number.isFinite(window?.usedPercent)) continue;
      const mins = window.windowDurationMins;
      const w = mins === 10080 ? capacity.weekly : mins === 300 ? capacity.fiveHour : undefined;
      if (!fresh(w, now)) continue;
      // Match formatQuotaPercent in the dashboard, including its exhaustion cutoff.
      window.usedPercent = w.usedPercent >= 99.5 ? 100 : Math.floor(w.usedPercent);
      window.resetsAt = null;
      changed = true;
    }
  }
  return changed ? JSON.stringify(rpc) : line;
}

const MAX_LINE = 256 * 1024;

// Orca's short-lived usage reader uses newline-delimited JSON-RPC. Never buffer
// entire conversations, oversized records or a growing list of request IDs.
export function rpcLines(map: (line: string) => string | Promise<string>): Transform {
  let pending = Buffer.alloc(0);
  let oversized = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const run = async () => {
        let start = 0;
        for (;;) {
          const end = chunk.indexOf(10, start);
          const part = chunk.subarray(start, end < 0 ? undefined : end);
          if (oversized || pending.length + part.length > MAX_LINE) {
            if (pending.length) this.push(pending);
            this.push(part);
            pending = Buffer.alloc(0);
            oversized = true;
          } else {
            pending = Buffer.concat([pending, part]);
          }
          if (end < 0) break;
          if (!oversized) {
            const line = pending.toString("utf8");
            const result = await map(line);
            this.push(result === line ? pending : Buffer.from(result));
          }
          this.push("\n");
          oversized = false;
          pending = Buffer.alloc(0);
          start = end + 1;
        }
      };
      run().then(() => done(), done);
    },
    flush(done) {
      if (pending.length) this.push(pending);
      done();
    },
  });
}

export function usageReader(read: () => Promise<CodexCapacityAggregation | undefined>) {
  const pending = new Map<string | number, ReturnType<typeof read>>();
  let lookup: ReturnType<typeof read> | undefined;
  return {
    input: rpcLines(line => {
      try {
        const message = JSON.parse(line);
        const id = message?.id;
        if (!Number.isSafeInteger(id) && !(typeof id === "string" && id.length <= 128)) return line;
        if (typeof message.method !== "string") return line;
        // Ignore ambiguous reused IDs and excess requests. The original RPC
        // still goes to Codex and its native response passes through.
        if (pending.delete(id) || message.method !== "account/rateLimits/read" || pending.size >= 8) return line;
        lookup ??= read().catch(() => undefined).finally(() => { lookup = undefined; });
        pending.set(id, lookup);
      } catch { /* Preserve the original bytes. */ }
      return line;
    }),
    output: rpcLines(async line => {
      if (!pending.size) return line;
      try {
        const message = JSON.parse(line);
        const current = pending.get(message?.id);
        if (!current || message.method) return line;
        pending.delete(message.id);
        if (message.error || !message.result?.rateLimits) return line;
        const data = await current;
        if (data) return projectUsage(line, message.id, data);
      } catch { /* Keep Codex's original response on any projection error. */ }
      return line;
    }),
  };
}
