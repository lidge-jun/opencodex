import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUpdateJob, startUpdateJob } from "../../src/update/job";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let dir: string;
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.OPENCODEX_HOME;
  dir = mkdtempSync(join(tmpdir(), "ocx-update-job-release-notes-"));
  process.env.OPENCODEX_HOME = dir;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  removeTreeWithRetry(dir);
});

describe("GUI update release notes persistence", () => {
  test.each([
    ["https://github.com/lidge-jun/opencodex/releases/latest", "https://github.com/lidge-jun/opencodex/releases/latest"],
    ["https://updates.example.invalid/release-notes", ""],
  ])("persists only the canonical release notes URL (%s)", (releaseNotesUrl, expected) => {
    const beforePid: ReturnType<typeof readUpdateJob>[] = [];
    const started = startUpdateJob("latest", false, {
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40",
        latestVersion: "2.7.41",
        channel: "latest",
        installer: "npm",
        updateAvailable: true,
        canUpdate: true,
        command: "npm install -g opencodex@2.7.41",
        releaseNotesUrl,
      }),
      spawnWorkerFn: (jobId) => {
        beforePid.push(readUpdateJob(jobId));
        return {
          pid: 888,
          unref: () => undefined,
          once: () => undefined,
        };
      },
    });

    const persisted = {
      id: started.id,
      status: "running",
      command: "npm install -g opencodex@2.7.41",
      releaseNotesUrl: expected,
    };
    expect(beforePid).toHaveLength(1);
    expect(beforePid[0]).toMatchObject(persisted);
    expect(beforePid[0]?.pid).toBeUndefined();
    expect(readUpdateJob(started.id)).toMatchObject({ ...persisted, pid: 888 });
  });
});
