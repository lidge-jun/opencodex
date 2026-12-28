/**
 * Preloaded into a child process: creates the file named by OCX_HOME_LEASE_BUSY_SIGNAL when the home lease
 * code first pauses before another attempt. It pauses only after a refusal, so a test can wait for the
 * contention itself instead of guessing how long a start takes to reach it.
 */
import { writeFileSync } from "node:fs";

const signal = process.env.OCX_HOME_LEASE_BUSY_SIGNAL;
const sleepSync = Bun.sleepSync;
if (signal) {
  Bun.sleepSync = ms => {
    if (/runtime[\\/]home-lease\.ts/.test(new Error().stack ?? "")) writeFileSync(signal, "");
    sleepSync(ms);
  };
}
