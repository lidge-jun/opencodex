import { inspectUpdateServiceHome } from "./service-home-authority";
import { isUpdateHomeProbe } from "./service-home-policy.mjs";

// This entry deliberately does not import the CLI root, status collector or launcher.
// --no-env-file is supplied by the Node parent; malformed/old entrypoints are unknown.
if (import.meta.main) {
  if (!isUpdateHomeProbe(process.argv.slice(2))) process.exit(1);
  const caller = process.env.OCX_UPDATE_PROBE_CWD;
  // Only a cross-drive relative setting needs the caller's per-drive snapshot.
  const driveCwd = (drive: string): string | undefined => {
    const snapshot = process.env.OCX_UPDATE_PROBE_DRIVE_CWDS;
    const dirs = snapshot && JSON.parse(snapshot);
    if (!dirs || typeof dirs !== "object" || Array.isArray(dirs)) throw new Error("Missing caller drive directories");
    const saved = dirs[drive];
    if (saved !== undefined && typeof saved !== "string") throw new Error("Invalid caller drive directory");
    return saved;
  };
  const authority = caller ? inspectUpdateServiceHome({ cwd: () => caller, driveCwd }) : inspectUpdateServiceHome();
  // Keep the original response shape for launchers that did not send a snapshot.
  const driveAware = caller && process.platform === "win32" && process.env.OCX_UPDATE_PROBE_DRIVE_CWDS !== undefined;
  console.log(JSON.stringify({ schemaVersion: 1, ...authority, ...(caller ? { cwdAware: true } : {}), ...(driveAware ? { driveAware: true } : {}) }));
}
