/**
 * Runs the supervisor and passes messages between it and the harness. If the supervisor is lost, its
 * processes become children of the guard, which ends them. If the guard is lost, the supervisor notices
 * its closed channel and ends the tree. Everything below the guard belongs to one start, so nothing else
 * can be hit, and the harness process itself needs no special setting.
 */
import { lstatSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { adoptOrphans } from "./linux";
import { teardownLimitMs, type GuardCommand, type GuardEvent, type SupervisorEvent } from "./protocol";
import { killTree, LINUX, treeIsGone, watchGroup } from "./tree";

if (LINUX) adoptOrphans();

/** Given at the start of the guard, so that the folder is removed even if the harness ends before it sends anything. */
const root = process.argv[2]!;
const rootEntry = () => lstatSync(root, { bigint: true, throwIfNoEntry: false });
/** The guard runs in this folder, so its number cannot go to another one meanwhile. */
const ownRoot = rootEntry();
let limitMs = 0;
/** The harness knows how the start ended, so it removes the temporary homes itself. */
let answered = false;

function send(event: GuardEvent): void {
  if (process.connected) process.send!(event);
}

// The supervisor gets a channel of its own.
const { NODE_CHANNEL_FD: _channel, NODE_CHANNEL_SERIALIZATION_MODE: _mode, ...env } = process.env;
const supervisor = Bun.spawn([process.execPath, join(dirname(import.meta.path), "supervisor.ts")], {
  env,
  stdin: "ignore",
  stdout: "inherit",
  stderr: "inherit",
  serialization: "json",
  ipc(event: SupervisorEvent) {
    // The process has a group of its own, named after its PID.
    if (event.type === "started") watchGroup(event.process.pid);
    if (process.connected && (event.type === "stopped" || event.type === "start_failed")) answered = true;
    send(event);
  },
});

const isRunning = () => supervisor.exitCode === null && supervisor.signalCode === null;

const lost = supervisor.exited.then(async () => {
  await killTree(treeIsGone);
  if (process.connected) answered = true;
  send({ type: "lost", treeGone: treeIsGone() });
});

/** The harness is done with this start, or it is gone. */
async function finish(): Promise<never> {
  try {
    if (isRunning()) {
      try {
        supervisor.disconnect();
      } catch {
        // Its channel is already closed, so it is ending.
      }
      const timer = setTimeout(() => supervisor.kill("SIGKILL"), limitMs);
      await supervisor.exited;
      clearTimeout(timer);
    }
    await lost;
    const current = rootEntry();
    if (!answered && current !== undefined && current.dev === ownRoot?.dev && current.ino === ownRoot.ino) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } finally {
    process.exit(0);
  }
}

process.on("message", (command: GuardCommand) => {
  if (command.type === "abandon") {
    supervisor.kill("SIGKILL");
    return;
  }
  if (command.type === "start") limitMs = teardownLimitMs(command.graceMs) + 1_000;
  try {
    if (isRunning()) supervisor.send(command);
  } catch {
    // The channel closes shortly before the exit is reported. Without a channel the supervisor is of no use.
    supervisor.kill("SIGKILL");
  }
});
process.on("disconnect", () => void finish());
if (!process.connected) void finish();
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => void finish());
