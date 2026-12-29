/**
 * Start the boot probation controller where neither the package swap nor a stop of the service can reach it.
 *
 * The controller judges a package that may have to be moved away, so it may hold nothing inside it: its files
 * are copied to "<home>/update/attempts/<attempt>/controller-<digest>", it works in "<home>/update", and it runs on a
 * Node outside the package. Under systemd it also has to leave the cgroup of the proxy's service, because
 * stopping the service kills everything in there.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseProbationRequest } from "./boot-probation.mjs";
import { notePath, readNotes } from "./boot-probation-probe.mjs";
import { probeSpawn } from "./mutation-guard.mjs";
import { resolveSystemdRunAsync, scopedCommand, systemdPlacement } from "./systemd-scope.mjs";
import { assertNotRealHomeUnderTest } from "./test-home-guard.mjs";

/** The controller and everything it imports, relative to "src/". The copy keeps these paths. */
export const CONTROLLER_FILES = Object.freeze([
  "update/boot-probation.mjs",
  "update/boot-probation-probe.mjs",
  "update/activation-journal.mjs",
  "update/lkg.mjs",
  "service/install-state-contract.mjs",
  "service/ownership-mutation-lease.mjs",
  "service/state-record.mjs",
  "lib/owner-directory.mjs",
  "lib/process-holder.mjs",
]);

const COPY_NAME = /^controller-[0-9a-f]{16}$/;
const KEPT_NOTE_NAME = /\.note\.json$/;

/**
 * What the controller and systemd-run need from the environment. It outlives the updater, so nothing else is
 * passed on: no provider keys, no lease, and no options for Node that could load code from the package. The
 * admin token can live only here, and the probe sends it to nobody but the proxy that already uses it.
 */
const ENVIRONMENT = new Set([
  "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "TEMP", "TMP", "TMPDIR",
  "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "OPENCODEX_ADMIN_AUTH_TOKEN",
]);
// Windows writes the same names in other cases, such as "Path".
const controllerEnvironment = env => Object.fromEntries(Object.entries(env).filter(([name]) => ENVIRONMENT.has(name.toUpperCase())));

function inside(path, root) {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/** Create the missing folders below "root". A link in the way could lead the copy somewhere else. */
function privateDirectory(root, segments) {
  let path = root;
  for (const segment of segments) {
    path = join(path, segment);
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error?.code !== "EEXIST") throw error; }
    if (!lstatSync(path).isDirectory()) throw new Error("the controller folder is not a real folder: " + path);
  }
  return path;
}

function placeFile(bytes, target, replace = false) {
  const present = replace ? undefined : lstatSync(target, { throwIfNoEntry: false });
  if (present) {
    if (present.isFile() && readFileSync(target).equals(bytes)) return;
    throw new Error("the controller folder holds another file: " + target);
  }
  const temporary = target + "." + randomUUID() + ".tmp";
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, target);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* it was renamed or never created */ }
    throw error;
  }
}

/**
 * Remove the copies of earlier attempts, which nothing starts again. One that still runs has loaded all its files.
 * The caller holds the journal lock and "attempt" is the one in the journal, so there is no later one to lose.
 */
export function removeOlderCopies(home, attempt) {
  try {
    assertNotRealHomeUnderTest(home);
    const attempts = join(home, "update", "attempts");
    for (const other of readdirSync(attempts, { withFileTypes: true })) {
      if (!other.isDirectory() || other.name === attempt) continue;
      const folder = join(attempts, other.name), entries = readdirSync(folder, { withFileTypes: true });
      const copies = entries.filter(entry => entry.isDirectory() ? COPY_NAME.test(entry.name) : KEPT_NOTE_NAME.test(entry.name));
      for (const { name } of copies) rmSync(join(folder, name), { recursive: true, force: true });
      if (copies.length > 0 && copies.length === entries.length) rmdirSync(folder);
    }
  } catch { /* the next update tries again */ }
}

/** Remove the notes of starts that the journal no longer lists. A version that keeps crashing would leave one each time. */
export function removeForgottenNotes(home, record) {
  try {
    assertNotRealHomeUnderTest(home);
    const listed = new Set(record.startAttempts?.map(({ id }) => id));
    for (const { id, start } of readNotes(home, record.attempt)) if (start !== null && !listed.has(start)) unlinkSync(notePath(home, record.attempt, id));
  } catch { /* the next start tries again */ }
}

/** Write the note of one spawned proxy (notePath). */
export function keepNote({ home, attempt, note }) {
  assertNotRealHomeUnderTest(home);
  privateDirectory(home, ["update", "attempts", attempt]);
  placeFile(Buffer.from(JSON.stringify(note)), notePath(home, attempt, note.id), true);
}

/**
 * Copy the controller for one attempt and return the path of its entry. Repeating it changes nothing. The version
 * before and the new one can both start one for the same attempt, so the folder is named after its content.
 */
export function stageProbationController({ home, attempt, sourceRoot = fileURLToPath(new URL("..", import.meta.url)) }) {
  assertNotRealHomeUnderTest(home);
  const files = CONTROLLER_FILES.map(file => ({ segments: file.split("/"), bytes: readFileSync(join(sourceRoot, ...file.split("/"))) }));
  const digest = files.reduce((hash, { bytes }) => hash.update(String(bytes.length) + ":").update(bytes), createHash("sha256")).digest("hex");
  const root = privateDirectory(home, ["update", "attempts", attempt, "controller-" + digest.slice(0, 16)]);
  for (const { segments, bytes } of files) placeFile(bytes, join(privateDirectory(root, segments.slice(0, -1)), segments.at(-1)));
  return join(root, ...CONTROLLER_FILES[0].split("/"));
}

/**
 * Start the controller for "request" (parseProbationRequest). Answers why not when it could not outlive what
 * it has to watch: a controller that dies with the service, or keeps the package busy, is worse than none.
 *
 * The search for systemd-run can take seconds, and the proxy serves others meanwhile. A caller that may exit
 * without waiting for the answer passes a synchronous "findSystemdRun". Then nothing is awaited before the spawn.
 */
export async function launchBootProbation(request, {
  runtime = process.execPath, env = process.env, platform = process.platform, sourceRoot,
  placement = () => systemdPlacement({ env }), findSystemdRun = resolveSystemdRunAsync, spawnChild = probeSpawn,
} = {}) {
  parseProbationRequest(request);
  const installRoot = realpathSync(request.installRoot), home = realpathSync(request.home);
  if (inside(realpathSync(runtime), installRoot)) return { launched: false, reason: "runtime_inside_install" };
  if (inside(home, installRoot)) return { launched: false, reason: "home_inside_install" };
  let systemdRun;
  if (platform === "linux") {
    const { inService, observed } = placement();
    if (!observed) return { launched: false, reason: "service_membership_unknown" };
    systemdRun = inService ? findSystemdRun() : undefined;
    if (typeof systemdRun?.then === "function") systemdRun = await systemdRun;
    if (inService && !systemdRun) return { launched: false, reason: "cannot_leave_service" };
  }
  let entry;
  try { entry = stageProbationController({ home: request.home, attempt: request.attempt, ...(sourceRoot ? { sourceRoot } : {}) }); }
  catch (error) { return { launched: false, reason: "copy_failed", code: error?.code, message: error?.message }; }
  const args = [entry, "--run", JSON.stringify(request)];
  const { command, argv } = systemdRun ? scopedCommand(systemdRun, runtime, args) : { command: runtime, argv: args };
  const child = spawnChild(command, argv, {
    cwd: join(request.home, "update"), detached: true, stdio: "ignore", windowsHide: true, env: controllerEnvironment(env),
  });
  return await new Promise(done => {
    child.once("error", error => done({ launched: false, reason: "spawn_failed", code: error?.code }));
    child.once("spawn", () => {
      child.unref();
      done({ launched: true, pid: child.pid, scoped: systemdRun !== undefined });
    });
  });
}
