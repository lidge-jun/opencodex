import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCodexUpdateJobList, checkCodexUpdateLeftovers } from "../../src/cli/doctor-codex-update";
import { codexCliUpdateRecoveryBlocksAdmission } from "../../src/codex/cli-update-recovery";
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
/** Made-up answers. Unless a test says otherwise, the records refuse the next update. */
function probes(answers: { alive?: boolean; gone?: boolean; platform?: NodeJS.Platform; blocks?: boolean | null } = {}) {
  return { blocks: () => answers.blocks === undefined ? true : answers.blocks, platform: answers.platform ?? "win32" as NodeJS.Platform, processAlive: () => answers.alive ?? false, childGone: () => answers.gone ?? false };
}
const RESTART = "Then restart the computer", REMOVE = /(Remove-Item|rm -r) .*/;

describe("ocx doctor after an unfinished Codex update", () => {
  test("says nothing when nothing is left", () => {
    const s = setup();
    expect(checkCodexUpdateLeftovers(s.config, [s.command, null, undefined, "codex"], probes({ blocks: false }))).toBeNull();
    s.record({ phase: "child", pgid: 77 });
    expect(checkCodexUpdateLeftovers(s.config, [s.command], probes({ blocks: false }))).toBeNull();
  });

  test("a check of the records that ran out of time is said, and is no open record by itself", () => {
    const s = setup();
    for (const files of [{ ".json": { phase: "terminal" } }, { ".json": { phase: "armed" }, ".terminal": { phase: "terminal" }, ".pending": "{" }]) {
      for (const [suffix, body] of Object.entries(files)) s.record(body, suffix);
      const report = checkCodexUpdateLeftovers(s.config, [s.command], probes({ blocks: null }))!;
      expect(report).toMatchObject({ failed: true, lines: [expect.stringContaining("Windows took too long"), expect.stringContaining("Run 'ocx doctor' again")] });
      expect(report.lines.some(line => REMOVE.test(line))).toBe(false);
    }
    mkdirSync(s.lock);
    const { lines } = checkCodexUpdateLeftovers(s.config, [s.command], probes({ blocks: null }))!;
    expect(lines[0]).toContain("Windows took too long");
    expect(lines.filter(line => REMOVE.test(line)).map(line => line.includes(".lock'"))).toEqual([true]);
    const t = setup(); t.record({ phase: "armed" });
    expect(checkCodexUpdateLeftovers(t.config, [t.command], probes({ blocks: null }))).not.toBeNull();
  });

  test("a lock alone: names it, cannot say whether the update runs, and removes nothing", () => {
    const s = setup(); mkdirSync(join(s.lock, "stage"), { recursive: true });
    const report = checkCodexUpdateLeftovers(s.config, [s.command, s.command.toUpperCase(), s.command], probes({ blocks: false }))!, text = report.lines.join("\n");
    expect(report.failed).toBe(true);
    expect(report.lines[0]).toBe("  !!  A Codex update left its lock, so the next update is refused: " + s.lock);
    expect(text).toContain("It is not recorded whether that update is still running.");
    expect(report.lines.filter(line => line.endsWith(" --version"))).toEqual(["         & '" + s.command.replace("'\u2018\u2019\u201a\u201b", "''\u2018\u2018\u2019\u2019\u201a\u201a\u201b\u201b") + "' --version"]);
    expect(text).not.toContain(RESTART);
    expect(report.lines.filter(line => REMOVE.test(line))).toEqual(["         Remove-Item -Recurse -Force -LiteralPath '" + s.lock.replace("'\u2018\u2019\u201a\u201b", "''\u2018\u2018\u2019\u2019\u201a\u201a\u201b\u201b") + "'"]);
    expect(readdirSync(s.lock)).toEqual(["stage"]);
  });

  test("the command that OpenCodex has stored finds the lock when PATH does not", () => {
    const s = setup(); mkdirSync(s.lock);
    writeFileSync(join(s.config, "codex-runtime.json"), JSON.stringify({ command: s.command }));
    expect(checkCodexUpdateLeftovers(s.config, [], probes({ blocks: false }))!.lines[0]).toContain(s.lock);
    writeFileSync(join(s.config, "codex-runtime.json"), "{");
    expect(checkCodexUpdateLeftovers(s.config, [], probes({ blocks: false }))).toBeNull();
  });

  test.each([
    ["no child was announced", { phase: "armed", windows: { jobName: null, creationTime: null } }, {}, false],
    ["the child is proven gone", { phase: "child", pgid: 77, windows: { jobName: JOB, creationTime: "1" } }, { gone: true }, false],
    ["the child is not proven gone", { phase: "child", pgid: 77, windows: { jobName: JOB, creationTime: "1" } }, {}, true],
    ["a child may have been started", { phase: "armed", windows: { jobName: JOB, creationTime: null } }, { gone: true }, true],
    ["the record cannot be read", "{", {}, true],
    ["armed outside Windows, where a child is not named before it starts", { phase: "armed" }, {}, true],
    ["the record names no parent", { phase: "child", parentPid: 0 }, { gone: true }, true],
  ] as const)("an open record, %s", (_name, body, answers, restart) => {
    const s = setup(); s.record(body);
    const report = checkCodexUpdateLeftovers(s.config, [s.command], probes(answers))!, text = report.lines.join("\n");
    expect(report.lines[0]).toBe("  !!  A Codex update has an open record, so Codex settings and updates can be refused: " + s.records);
    expect(text.includes(RESTART)).toBe(restart);
    expect(text.includes("may still be running")).toBe(restart);
    expect(text.includes("No process of that update is running.")).toBe(!restart);
  });

  test.each([
    ["only the first write was started", { ".pending": { phase: "armed", windows: { jobName: null, creationTime: null } } }],
    ["the write of the child was not finished", { ".json": { phase: "armed", windows: { jobName: null, creationTime: null } }, ".pending": "{" }],
    ["a proof without its record", { ".proof": { phase: "armed" } }],
    ["an end that cannot be read", { ".terminal": "{" }],
    ["a file it does not know", { ".bak": "" }],
  ] as const)("a record that is open for another reason is not called ended: %s", (_name, files) => {
    const s = setup();
    for (const [suffix, body] of Object.entries(files)) s.record(body, suffix);
    const text = checkCodexUpdateLeftovers(s.config, [s.command], probes())!.lines.join("\n");
    expect(text).toContain("A Codex update has an open record, so Codex settings and updates can be refused: " + s.records);
    expect(text).toContain("may still be running"); expect(text).toContain(RESTART);
  });

  test.skipIf(process.platform === "win32")("it reports exactly what makes a setting be refused", () => {
    const ended = 2 ** 22 + 1, other = "99999999-2222-4333-8444-555555555555";
    const cases: [string, (records: string, put: (suffix: string, change?: object, mode?: number) => void) => void][] = [];
    for (const suffix of [".json", ".pending", ".terminal", ".terminal.pending", ".proof", ".proof.pending", ".bak"]) for (const phase of ["armed", "child", "terminal"]) for (const parentPid of [process.pid, ended]) {
      cases.push([suffix + " " + phase + " " + (parentPid === ended ? "ended" : "running"), (_records, put) => put(suffix, { phase, parentPid, pgid: phase === "child" ? ended : null })]);
    }
    for (const suffix of [".json", ".terminal"]) for (const [name, change] of Object.entries({ version: { version: 2 }, token: { token: other }, parent: { parentPid: 0 } })) {
      cases.push([suffix + " with a wrong " + name, (_records, put) => put(suffix, { phase: "terminal", ...change })]);
    }
    cases.push(["an end that others can read", (_records, put) => put(".terminal", { phase: "terminal" }, 0o644)],
      ["a linked end", (records, put) => { put(".end", { phase: "terminal" }); renameSync(join(records, TOKEN + ".end"), join(records, "..", "end")); symlinkSync(join("..", "end"), join(records, TOKEN + ".terminal")); }],
      ["a folder that others can read", (records, put) => { put(".terminal", { phase: "terminal" }); chmodSync(records, 0o755); }],
      ...[256, 257].map(count => [count + " ended updates", (records: string) => {
        for (let i = 0; i < count; i++) {
          const token = "11111111-2222-4333-8444-" + String(i).padStart(12, "0");
          writeFileSync(join(records, token + ".terminal"), JSON.stringify({ version: 1, token, parentPid: ended, phase: "terminal", pgid: null }), { mode: 0o600 });
        }
      }] as (typeof cases)[number]));
    const answers = new Set<boolean>();
    for (const [name, make] of cases) {
      const s = setup(); chmodSync(s.config, 0o700); mkdirSync(s.records, { mode: 0o700 });
      make(s.records, (suffix, change = {}, mode = 0o600) => writeFileSync(join(s.records, TOKEN + suffix), JSON.stringify({ version: 1, token: TOKEN, parentPid: ended, phase: "armed", pgid: null, ...change }), { mode }));
      const refused = codexCliUpdateRecoveryBlocksAdmission(s.config), before = readdirSync(s.records).sort();
      expect({ name, reported: checkCodexUpdateLeftovers(s.config, [s.command]) !== null }).toEqual({ name, reported: refused });
      expect(readdirSync(s.records).sort()).toEqual(before);
      answers.add(refused);
    }
    expect(answers.size).toBe(2);
  });

  test("the version is asked of the installation with the lock, else of the selected one", () => {
    const s = setup(), other = join(s.prefix, "..", "other", "codex.cmd"), version = (commands: (string | null)[], blocks: boolean) =>
      checkCodexUpdateLeftovers(s.config, commands, probes({ blocks, platform: "linux" }))!.lines.filter(line => line.endsWith("--version")).map(line => line.trim());
    const plain = (path: string) => "'" + path.replaceAll("'", "'\\''") + "' --version";
    s.record({ phase: "armed" });
    expect(version([other, s.command], true)).toEqual([plain(other)]);
    expect(version([null], true)).toEqual(["codex --version"]);
    mkdirSync(s.lock);
    expect(version([other, s.command], true)).toEqual([plain(s.command)]);
  });

  test("too many finished records are no open update, and nothing is to be removed by hand", () => {
    const s = setup(); mkdirSync(s.records, { recursive: true });
    const put = (index: number, body: object) => { const token = TOKEN.slice(0, -4) + String(index).padStart(4, "0");
      writeFileSync(join(s.records, token + ".json"), JSON.stringify({ version: 1, token, parentPid: 4242, pgid: null, ...body })); };
    for (let index = 0; index < 257; index++) put(index, { phase: "terminal" });
    const report = checkCodexUpdateLeftovers(s.config, [s.command], probes())!;
    expect(report).toMatchObject({ failed: true, open: false, lines: [expect.stringContaining("257 records of finished Codex updates"), expect.stringContaining("'ocx start'")] });
    expect(report.lines.some(line => REMOVE.test(line) || line.includes("may still be running"))).toBe(false);
    mkdirSync(s.lock);
    const locked = checkCodexUpdateLeftovers(s.config, [s.command], probes())!;
    expect(locked.lines.filter(line => REMOVE.test(line)).map(line => line.includes(".lock'"))).toEqual([true]);
    // The lock can belong to an update that is still preparing, so only the records may be called closed.
    expect(locked.open).toBe(true); expect(locked.lines.join("\n")).toContain("It is not recorded whether that update is still running."); expect(locked.lines.join("\n")).not.toContain("No update is open");
    put(3, { phase: "armed" });
    expect(checkCodexUpdateLeftovers(s.config, [s.command], probes())!.lines.join("\n")).toContain("has an open record");
    put(3, { phase: "terminal" });
    // The name of a file proves nothing: unreadable ends, another owner and a proof without its record stay unclear.
    for (const [suffix, body] of [[".terminal", "{"], [".terminal", JSON.stringify({ version: 1, token: TOKEN, parentPid: 4242, pgid: null, phase: "armed" })],
      [".json", JSON.stringify({ version: 1, token: "other", parentPid: 4242, pgid: null, phase: "terminal" })], [".proof", "{}"]] as const) {
      s.record(body, suffix);
      const unclear = checkCodexUpdateLeftovers(s.config, [s.command], probes())!;
      expect(unclear.open, suffix).toBe(true); expect(unclear.lines.join("\n")).not.toContain("None of these records is open");
      rmSync(join(s.records, TOKEN + suffix));
    }
    expect(checkCodexUpdateLeftovers(s.config, [s.command], probes())!.lines[0]).toContain("None of these records is open");
  });

  test("only records that refuse keep old jobs from making room, a leftover lock does not", async () => {
    const asked: unknown[] = [], ask = async (s: ReturnType<typeof setup>, blocks: boolean | null) => {
      const leftovers = checkCodexUpdateLeftovers(s.config, [s.command], probes({ blocks }));
      expect(leftovers).not.toBeNull();
      await checkCodexUpdateJobList("unused", leftovers, async (_home, blocked) => { asked.push(blocked); return null; });
    };
    const lock = setup(); mkdirSync(lock.lock);
    await ask(lock, false); await ask(lock, null);
    const record = setup(); record.record({ phase: "armed" });
    await ask(record, true);
    expect(asked).toEqual([false, false, true]);
  });

  test("a full list of update jobs is named with what helps, and never with a removal", async () => {
    const lines = async (full: Awaited<ReturnType<NonNullable<Parameters<typeof checkCodexUpdateJobList>[2]>>>, leftovers: Parameters<typeof checkCodexUpdateJobList>[1] = null) => (await checkCodexUpdateJobList("unused", leftovers, async () => full))?.lines.join("\n");
    expect(await lines(null)).toBeUndefined();
    expect(await checkCodexUpdateJobList("unused", null, async () => { throw new Error("unsafe_store"); })).toBeNull();
    const waiting = false, freeAt = "2026-12-24T10:00:00.000Z", soon = (await lines({ finished: 60, unclear: 4, freeAt, waiting }))!, never = (await lines({ finished: 0, unclear: 64, freeAt: null, waiting }))!;
    for (const text of ["full (64)", "60 finished, 4 still running", new Date(freeAt).toLocaleString()]) expect(soon).toContain(text);
    expect(never).toContain("None of them makes room by itself");
    for (const text of [soon, never]) { expect(text).toContain("run 'ocx system codex-cli-update plan'"); expect(text).not.toContain("npm install"); expect(text).toContain("Codex settings still work"); expect(text).not.toMatch(REMOVE); }
    // An update may still be open, so nothing here may go around it.
    for (const text of [(await lines({ finished: 60, unclear: 4, freeAt, waiting }, { lines: [], failed: true, open: true }))!, (await lines({ finished: 0, unclear: 64, freeAt: null, waiting }, { lines: [], failed: true, open: true }))!]) {
      expect(text).toContain("Follow the steps above first"); expect(text).not.toMatch(/npm install|codex-cli-update plan/); expect(text).not.toContain("settings still work");
    }
    // Too many finished records: no update is open, but settings are refused until OpenCodex has started again.
    const both = (await lines({ finished: 60, unclear: 4, freeAt, waiting }, { lines: [], failed: true, open: false }))!;
    expect(both).toContain("codex-cli-update plan"); expect(both).not.toMatch(/settings still work|may still be open/);
    // Old jobs could make room, but only when nothing blocks the next update any more.
    for (const open of [true, false]) {
      const blocked = (await lines({ finished: 64, unclear: 0, freeAt, waiting: true }, { lines: [], failed: true, open }))!;
      expect(blocked).toContain("make room for the next update once the steps above are done"); expect(blocked).not.toMatch(/codex-cli-update plan|settings still work|The first one/);
    }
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
