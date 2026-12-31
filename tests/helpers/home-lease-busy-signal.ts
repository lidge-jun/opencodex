/**
 * Preloaded into a child process: creates the file named by OCX_HOME_LEASE_BUSY_SIGNAL when the home lease
 * code first pauses before another attempt, or is about to ask for the config transaction of a write beside a
 * server. It pauses only after a refusal, so a test can wait for the contention itself instead of guessing how
 * long a start takes to reach it.
 */
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";

const signal = process.env.OCX_HOME_LEASE_BUSY_SIGNAL;
const sleepSync = Bun.sleepSync;
if (signal) {
  Bun.sleepSync = ms => {
    if (/runtime[\\/]home-lease\.ts/.test(new Error().stack ?? "")) writeFileSync(signal, "");
    sleepSync(ms);
  };
  const execute = Database.prototype.exec;
  Database.prototype.exec = function (this: Database, sql: string, ...rest: never[]) {
    if (sql.endsWith("; BEGIN IMMEDIATE") && /holdFence/.test(new Error().stack ?? "")) writeFileSync(signal, "");
    return execute.call(this, sql, ...rest);
  } as typeof execute;
}
