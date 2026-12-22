import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCodexUpdateLeftovers } from "../../src/cli/doctor-codex-update";
import { resolveTrustedWindowsPowerShellExe } from "../../src/lib/windows-elevation";

const TOKEN = "11111111-2222-4333-8444-555555555555", JOB = "Global\\ocx-cli-" + TOKEN;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "ocx-update-left-'\u2018\u2019\u201a\u201b")); roots.push(root);
  const config = join(root, "home"), prefix = join(root, "npm"), records = join(config, "codex-cli-update-recovery"), lock = join(prefix, ".ocx-codex-cli-apply.lock");
  mkdirSync(config); mkdirSync(prefix);
  return { config, prefix, records, lock, command: join(prefix, "codex.cmd"),
    record(body: object | string, suffix = ".json") {
      mkdirSync(records, { recursive: true });
      writeFileSync(join(records, TOKEN + suffix), typeof body === "string" ? body : JSON.stringify({ version: 1, token: TOKEN, parentPid: 4242, pgid: null, ...body }));
    } };
}
function probes(answers: { alive?: boolean; gone?: boolean; platform?: NodeJS.Platform } = {}) {
  return { platform: answers.platform ?? "win32" as NodeJS.Platform, processAlive: () => answers.alive ?? false, childGone: () => answers.gone ?? false };
}
const RESTART = "Then restart the computer", REMOVE = /(Remove-Item|rm -r) .*/;

describe("ocx doctor after an unfinished Codex update", () => {
  test("says nothing when nothing is left", () => {
    const s = setup();
    expect(checkCodexUpdateLeftovers(s.config, [s.command, null, undefined, "codex"], probes())).toBeNull();
    s.record({ phase: "terminal" });
    expect(checkCodexUpdateLeftovers(s.config, [s.command], probes())).toBeNull();
    s.record({ phase: "armed" }); s.record({ phase: "terminal" }, ".terminal");
    expect(checkCodexUpdateLeftovers(s.config, [s.command], probes())).toBeNull();
  });

  test("a lock alone: names it, cannot say whether the update runs, and removes nothing", () => {
    const s = setup(); mkdirSync(join(s.lock, "stage"), { recursive: true });
    const report = checkCodexUpdateLeftovers(s.config, [s.command, s.command.toUpperCase(), s.command], probes())!, text = report.lines.join("\n");
    expect(report.failed).toBe(true);
    expect(report.lines[0]).toBe("  !!  A Codex update left its lock, so the next update is refused: " + s.lock);
    expect(text).toContain("It is not recorded whether that update is still running.");
    expect(text).toContain("Run 'codex --version'. The installed version shows whether the update worked.");
    expect(text).not.toContain(RESTART);
    expect(report.lines.filter(line => REMOVE.test(line))).toEqual(["         Remove-Item -Recurse -Force -LiteralPath '" + s.lock.replace("'\u2018\u2019\u201a\u201b", "''\u2018\u2018\u2019\u2019\u201a\u201a\u201b\u201b") + "'"]);
    expect(readdirSync(s.lock)).toEqual(["stage"]);
  });

  test("the command that OpenCodex has stored finds the lock when PATH does not", () => {
    const s = setup(); mkdirSync(s.lock);
    writeFileSync(join(s.config, "codex-runtime.json"), JSON.stringify({ command: s.command }));
    expect(checkCodexUpdateLeftovers(s.config, [], probes())!.lines[0]).toContain(s.lock);
    writeFileSync(join(s.config, "codex-runtime.json"), "{");
    expect(checkCodexUpdateLeftovers(s.config, [], probes())).toBeNull();
  });

  test.each([
    ["no child was announced", { phase: "armed", windows: { jobName: null, creationTime: null } }, {}, false],
    ["the child is proven gone", { phase: "child", pgid: 77, windows: { jobName: JOB, creationTime: "1" } }, { gone: true }, false],
    ["the child is not proven gone", { phase: "child", pgid: 77, windows: { jobName: JOB, creationTime: "1" } }, {}, true],
    ["a child may have been started", { phase: "armed", windows: { jobName: JOB, creationTime: null } }, { gone: true }, true],
    ["the record cannot be read", "{", {}, true],
    ["the record names no parent", { phase: "child", parentPid: 0 }, { gone: true }, true],
  ] as const)("an open record, %s", (_name, body, answers, restart) => {
    const s = setup(); s.record(body);
    const report = checkCodexUpdateLeftovers(s.config, [s.command], probes(answers))!, text = report.lines.join("\n");
    expect(report.lines[0]).toBe("  !!  A Codex update has an open record, so Codex settings and updates can be refused: " + s.records);
    expect(text.includes(RESTART)).toBe(restart);
    expect(text.includes("may still be running")).toBe(restart);
    expect(text.includes("No process of that update is running.")).toBe(!restart);
  });

  test("a running starter is named, and lock and record are both listed", () => {
    const s = setup(); mkdirSync(s.lock); s.record({ phase: "armed" });
    const { lines } = checkCodexUpdateLeftovers(s.config, [s.command], probes({ alive: true }))!;
    expect(lines).toContain("      The program that started it is still running (process 4242).");
    expect(lines.filter(line => REMOVE.test(line)).map(line => line.includes(".lock'"))).toEqual([true, false]);
  });

  test("the printed command removes exactly the leftovers, also with every kind of quote in the path", () => {
    const windows = process.platform === "win32";
    const s = setup(); mkdirSync(join(s.lock, "stage"), { recursive: true }); s.record({ phase: "armed" });
    const { lines } = checkCodexUpdateLeftovers(s.config, [windows ? s.command : join(s.prefix, "bin", "codex")], probes({ platform: windows ? "win32" : "linux" }))!;
    const commands = lines.filter(line => REMOVE.test(line));
    expect(commands).toHaveLength(2);
    for (const command of commands) {
      const run = windows ? spawnSync(resolveTrustedWindowsPowerShellExe(), ["-NoProfile", "-NonInteractive", "-Command", command.trim()]) : spawnSync("sh", ["-c", command.trim()]);
      expect({ status: run.status, error: String(run.stderr) }).toEqual({ status: 0, error: "" });
    }
    expect([s.lock, s.records, s.prefix, s.config].map(path => existsSync(path))).toEqual([false, false, true, true]);
  }, 60_000);
});
