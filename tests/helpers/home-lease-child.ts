/** Real second process for the home-lease tests. One mode per behavior it stands in for. */
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const payload = JSON.parse(process.env.OCX_HOME_LEASE_CHILD ?? "{}") as {
  mode: "server" | "cli" | "published-server" | "foreign-engine" | "crash-between-locks" | "crash-mid-transition" | "cli-write" | "cli-credential" | "cli-check" | "sleeper";
  held?: string;
  release?: string;
  port?: number;
};
const home = process.env.OPENCODEX_HOME!;

function waitFor(path: string | undefined): void {
  while (path && !existsSync(path)) Bun.sleepSync(10);
}
function hold(detail: Record<string, unknown> = {}): void {
  // Renamed into place, so the parent never reads a half-written marker.
  if (payload.held) {
    writeFileSync(`${payload.held}.tmp`, JSON.stringify(detail));
    require("node:fs").renameSync(`${payload.held}.tmp`, payload.held);
  }
  waitFor(payload.release);
}
function report(value: Record<string, unknown>): void {
  console.log(JSON.stringify(value));
}
/** A write attempt's outcome, down to the code of the refusal that caused it. */
function attempt(write: () => void): string {
  try { write(); return "written"; } catch (error) {
    const cause = (error as { cause?: { code?: unknown } }).cause;
    return String(cause?.code ?? (error as { code?: unknown }).code ?? error);
  }
}

try {
  if (payload.mode === "published-server") {
    // What 2.100.38 does, in plain SQL: one immediate transaction on the only lock it knows.
    const owner = new Database(join(home, "spend-ledger-owner.sqlite"), { create: true });
    owner.exec("PRAGMA locking_mode = NORMAL; PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    hold();
    owner.exec("ROLLBACK");
    owner.close();
    report({ status: "acquired" });
  } else if (payload.mode === "foreign-engine") {
    // Another engine: the same lock file and descriptor, no code of ours.
    const lease = new Database(join(home, "home-lease.sqlite"), { create: true });
    lease.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
    writeFileSync(join(home, "home-lease.json"), JSON.stringify({
      schema: 1, homeId: "other-engine-home", role: "server", engine: "rust", version: "3.0.0", buildSha: "abc", bootId: null,
      pid: process.pid, startId: null, writerEpoch: 41, stateRead: {},
    }));
    hold();
    lease.exec("ROLLBACK");
    lease.close();
    report({ status: "acquired" });
  } else if (payload.mode === "crash-mid-transition") {
    // The epoch is published to the fence, then the process dies before the lease records it.
    const { claimNextEpoch } = await import("../../src/runtime/writer-epoch");
    const lease = new Database(join(home, "home-lease.sqlite"));
    lease.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
    const row = lease.query("SELECT writer_epoch FROM home_lease").get() as { writer_epoch: number };
    const next = claimNextEpoch(home, row.writer_epoch, 1_000);
    lease.query("UPDATE home_lease SET writer_epoch = ?").run(next as number);
    hold({ next });
  } else {
    const { acquireHomeLease, enableCliHomeLease } = await import("../../src/runtime/home-lease");
    if (payload.mode === "cli" || payload.mode === "crash-between-locks") {
      const lease = acquireHomeLease({ role: payload.mode === "cli" ? "cli" : "server" });
      hold({ epoch: lease.writerEpoch });
      lease.release();
      report({ status: "acquired" });
    } else if (payload.mode === "cli-write") {
      enableCliHomeLease();
      const { mutatePersistedConfig } = await import("../../src/config");
      const outcome = attempt(() => { mutatePersistedConfig(config => { config.port = payload.port!; return { changed: true, value: undefined }; }); });
      report({ status: outcome });
    } else if (payload.mode === "cli-credential") {
      // Takes no config transaction, so the home lease alone orders it.
      enableCliHomeLease();
      const { saveCredential } = await import("../../src/oauth/store");
      const status = await saveCredential("xai", { access: "cli-access", refresh: "cli-refresh", expires: 1 })
        .then(() => "written", error => String(error?.code ?? error));
      report({ status });
    } else if (payload.mode === "cli-check") {
      enableCliHomeLease();
      const { withConfigMutationCheckSync } = await import("../../src/config/mutation-lock");
      withConfigMutationCheckSync(() => {
        hold();
        // Long enough for the parent to be waiting on this check before it says that it is over.
        Bun.sleepSync(150);
        writeFileSync(`${payload.release}.ended`, "");
      });
      report({ status: "checked" });
    } else {
      const { acquireSpendLedgerServerLifecycle } = await import("../../src/server/index/spend-ledger-lifecycle");
      const { sharedSpendLedger } = await import("../../src/lib/spend-reservation-ledger");
      const lifecycle = acquireSpendLedgerServerLifecycle(home);
      const ledger = payload.mode === "sleeper" ? sharedSpendLedger() : null;
      ledger?.reserve({ sendId: "early", scopes: { rootId: "early" }, inputTokens: 1, outputCeilingTokens: 1 });
      hold({ epoch: (JSON.parse(readFileSync(join(home, "home-lease.json"), "utf8")) as { writerEpoch: number }).writerEpoch });
      if (ledger) {
        const { saveConfig, loadConfig } = await import("../../src/config");
        const { saveCredential } = await import("../../src/oauth/store");
        report({
          config: attempt(() => { saveConfig({ ...loadConfig(), port: 6666 }); }),
          spend: attempt(() => { ledger.reserve({ sendId: "late", scopes: { rootId: "late" }, inputTokens: 1, outputCeilingTokens: 1 }); }),
          auth: await saveCredential("xai", { access: "late-access", refresh: "late-refresh", expires: 1 }).then(() => "written", error => String(error?.code ?? error)),
        });
      }
      lifecycle.release();
      if (!ledger) report({ status: "acquired" });
    }
  }
} catch (error) {
  report({ status: "refused", code: (error as { code?: unknown }).code ?? "UNKNOWN", message: String((error as Error).message) });
}
