/**
 * scripts/ci/native-parity.ts judges the native/ocx-e2e harness: a scenario or negative control that is
 * missing, skipped, stale or repeated fails, whatever the harness exit code says.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildIsolatedEnv, type IsolatedHomes } from "../../native/ocx-e2e/drive/guards";
import { runNegativeControls } from "../../native/ocx-e2e/verifier/negative-controls";
import { M1_SCENARIOS } from "../../native/ocx-e2e/verifier/types";
import { CONTROLS, SCENARIOS, checkComparison, checkControls, type Expected } from "../../scripts/ci/native-parity";
import { fixtureGitEnv } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

type Row = Record<string, unknown>;
const SHA = "a".repeat(40);
const native: Expected = { run: "ts-vs-rust", sha: SHA, rust: "PASS" };
const same: Expected = { run: "ts-vs-ts", sha: SHA, rust: "NOT_RUN" };
const rows = (expected: Expected): Row[] => SCENARIOS.map(id => ({
  run: expected.run, scope: "M1-v1", id, ts_sha: SHA, candidate_sha: SHA, partialRun: false, allowStaleRustBin: false,
  buildSha: expected.rust === "PASS" ? SHA : null, buildDirty: expected.rust === "PASS" ? false : null,
  ts: "PASS", rust: expected.rust, diff: "PASS", verdict: "PASS",
}));
const jsonl = (list: readonly unknown[]): string => list.map(row => JSON.stringify(row)).join("\n") + "\n";
const changed = (change: Row): Row[] => rows(native).map(row => row.id === "R05" ? { ...row, ...change } : row);

describe("the scenario rows", () => {
  test("the twelve scenarios are the ones the harness knows", () => {
    expect(SCENARIOS).toHaveLength(12);
    expect([...SCENARIOS] as string[]).toEqual([...M1_SCENARIOS]);
  });

  test("twelve passes are accepted for both comparisons", () => {
    for (const expected of [same, native]) {
      expect(checkComparison(jsonl(rows(expected)), expected)).toEqual({
        states: Object.fromEntries(SCENARIOS.map(id => [id, "PASS"])), problems: [],
      });
    }
  });

  test("known differences are counted against Rust and refused between two TypeScript runs", () => {
    expect(checkComparison(jsonl(changed({ knownDifferences: 3 })), native)).toMatchObject({ known: { R05: 3 }, problems: [] });
    expect(checkComparison(jsonl(changed({ knownDifferences: 3, verdict: "FAIL" })), native).known).toBeUndefined();
    expect(checkComparison(jsonl(rows(same).map(row => ({ ...row, knownDifferences: 0 }))), same).problems).toHaveLength(12);
  });

  test("a scenario without a row is reported as not run", () => {
    const missing = checkComparison(jsonl(rows(native).filter(row => row.id !== "R05")), native);
    expect(missing.states.R05).toBe("NOT_RUN");
    expect(missing.problems).toEqual(["R05: no row"]);
    for (const nothing of [null, "", "\n"]) {
      const checked = checkComparison(nothing, native);
      expect(Object.values(checked.states)).toEqual(SCENARIOS.map(() => "NOT_RUN"));
      expect(checked.problems).toHaveLength(12);
    }
  });

  test("every verdict but PASS keeps its name and fails", () => {
    for (const verdict of ["FAIL", "BLOCKED", "UNSUPPORTED", "SKIP", "NOT_RUN", "STALE", "FLAKY"]) {
      const checked = checkComparison(jsonl(changed({ verdict })), native);
      expect(checked.states.R05, verdict).toBe(verdict);
      expect(checked.problems, verdict).toHaveLength(1);
    }
    for (const verdict of ["pass", "| PASS |", null, undefined, 1]) {
      const checked = checkComparison(jsonl(changed({ verdict })), native);
      expect(checked.states.R05, String(verdict)).toBe("INVALID");
      expect(checked.problems, String(verdict)).toHaveLength(1);
    }
  });

  test("a pass that another field contradicts is invalid", () => {
    const changes: Row[] = [
      { ts: "FAIL" }, { rust: "NOT_RUN" }, { rust: "SKIP" }, { diff: "SKIP" }, { run: "ts-vs-ts" }, { partialRun: true },
      { scope: "foreign" }, { scope: undefined }, { ts_sha: "b".repeat(40) }, { ts_sha: null },
      { allowStaleRustBin: true }, { candidate_sha: "b".repeat(40) }, { buildSha: "b".repeat(40) }, { buildSha: null },
      { buildDirty: true }, { buildDirty: null },
    ];
    for (const change of changes) {
      const checked = checkComparison(jsonl(changed(change)), native);
      expect(checked.states.R05, JSON.stringify(change)).toBe("INVALID");
      expect(checked.problems, JSON.stringify(change)).toHaveLength(1);
    }
    // The TypeScript comparison has no Rust result, so one that claims it is wrong as well.
    expect(checkComparison(jsonl(rows(same).map(row => ({ ...row, rust: "PASS" }))), same).problems).toHaveLength(12);
  });

  test("repeated, unknown and malformed rows fail", () => {
    const repeated = checkComparison(jsonl([...rows(native), rows(native)[0]]), native);
    expect(repeated.states.R01).toBe("INVALID");
    expect(repeated.problems).toEqual(["R01: more than one row"]);
    for (const line of ['{"id":"R11","verdict":"PASS"}', "[]", "null", "{", '{"id":"__proto__"}']) {
      expect(checkComparison(jsonl(rows(native)) + line + "\n", native).problems, line).toHaveLength(1);
    }
  });

  test("an unknown commit fails even when the rows agree with it", () => {
    const list = rows(native).map(row => ({ ...row, ts_sha: "", candidate_sha: "", buildSha: "" }));
    expect(checkComparison(jsonl(list), { ...native, sha: "" }).problems).toEqual(["the checked-out commit is unknown"]);
  });
});

describe("the negative controls", () => {
  test("the harness rejects all four broken traces", () => {
    expect(checkControls(runNegativeControls())).toEqual({
      states: { NC01: "REJECTED", NC02: "REJECTED", NC03: "REJECTED", NC04: "REJECTED" }, problems: [],
    });
  });

  test("an accepted, missing, repeated or unknown control fails", () => {
    const all: Row[] = CONTROLS.map(id => ({ id, rejectedAsExpected: true }));
    for (const id of CONTROLS) {
      for (const rejectedAsExpected of [false, undefined, "true"]) {
        const accepted = checkControls(all.map(result => result.id === id ? { id, rejectedAsExpected } : result));
        expect(accepted.states[id]).toBe("ACCEPTED");
        expect(accepted.problems).toEqual([id + ": the broken trace was accepted"]);
      }
      const missing = checkControls(all.filter(result => result.id !== id));
      expect(missing.states[id]).toBe("NOT_RUN");
      expect(missing.problems).toEqual([id + ": not run"]);
      expect(checkControls([...all, { id, rejectedAsExpected: true }])).toMatchObject({ states: { [id]: "INVALID" }, problems: [id + ": reported more than once"] });
    }
    expect(checkControls([...all, { id: "NC05", rejectedAsExpected: true }]).problems).toEqual(["unknown negative control: NC05"]);
    expect(checkControls([]).problems).toHaveLength(4);
  });
});

test("the harness starts its children without the user's service manager or a transpiler cache", () => {
  const names = ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"];
  const before = names.map(name => process.env[name]);
  try {
    for (const name of names) process.env[name] = "/fixture/" + name;
    const homes: IsolatedHomes = { root: "/fixture", home: "/fixture/home", ocxHome: "/fixture/ocx", codexHome: "/fixture/codex", tmp: "/fixture/tmp", bin: "/fixture/bin" };
    const env = buildIsolatedEnv(homes);
    expect(names.filter(name => name in env)).toEqual([]);
    expect(env.HOME).toBe("/fixture/home");
    // A child that outlives its engine must not write a cache into the home that is being removed.
    expect(env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe("0");
  } finally {
    names.forEach((name, index) => { if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index]; });
  }
});

describe("the script with a stand-in harness", () => {
  let directory: string;
  let sha: string;
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
  };
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "ocx-native-parity-test-"));
    for (const path of ["scripts/ci/native-parity.ts", "scripts/git-repository-env.ts"]) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      copyFileSync(repoPath(...path.split("/")), join(directory, path));
    }
    write("native/ocx-e2e/upstream/self-check.ts", 'process.exit(process.env.FIXTURE === "upstream" || process.env.GIT_DIR ? 1 : 0);\n');
    write("native/ocx-e2e/verifier/self-check.ts", 'process.exit(process.env.FIXTURE === "verifier" ? 1 : 0);\n');
    write("native/ocx-e2e/verifier/negative-controls.ts", [
      "export function runNegativeControls() {",
      '  if (process.env.FIXTURE === "controls-throw") throw new Error("broken baseline");',
      '  return ["NC01", "NC02", "NC03", "NC04"].map(id => ({ id, rejectedAsExpected: !(process.env.FIXTURE === "control" && id === "NC03") }));',
      "}", "",
    ].join("\n"));
    write("native/ocx-e2e/verifier/run-m1.ts", [
      'import { readdirSync, readlinkSync, writeFileSync } from "node:fs";',
      'import { basename, dirname } from "node:path";',
      "const args = process.argv.slice(2);",
      "const value = (flag: string) => args[args.indexOf(flag) + 1]!;",
      'const rust = value("--engine-b") === "rust";',
      'const mode = rust ? process.env.FIXTURE : "";',
      'if (mode === "no-start") process.exit(1);',
      'if (mode === "commands") process.stdout.write("::error::forged\\n::stop-commands::guess\\n::guess::\\n::add-mask::PASS\\n::notice::no line end");',
      // Everything the program can learn about its output and the script's folder, tried as the end marker.
      'if (mode === "commands") {',
      '  const names = readdirSync(dirname(value("--out-jsonl")));',
      '  try { names.push(basename(readlinkSync("/proc/self/fd/1"))); } catch { /* Linux only */ }',
      '  for (const name of names) for (const guess of [name, name.replace(/\\.[a-z]+$/, "")]) console.log("::" + guess + "::\\n::error::forged with a found name");',
      "}",
      // A process that is left behind and still holds the output. It writes once the script's summary exists, so
      // after the script turned command processing on again for the last time. It gives up when the folder is gone.
      `if (mode === "late") Bun.spawn(["sh", "-c", 'while [ -d scripts ] && [ ! -s summary.md ]; do sleep 0.05; done; echo ::error::late; echo > late-done'],`,
      '  { stdin: "ignore", stdout: "inherit", stderr: "inherit" }).unref();',
      'if (mode === "commands") process.stderr.write("::error::forged on stderr\\n::warning::no line end");',
      'if (mode === "killed") process.kill(process.pid, "SIGKILL");',
      'const sha = process.env.FIXTURE_SHA!;',
      "const ids = " + JSON.stringify(SCENARIOS) + ".filter(id => !(mode === \"partial\" && id === \"R09\"));",
      'writeFileSync(value("--out-jsonl"), ids.map(id => JSON.stringify({ run: value("--run-id"), scope: "M1-v1", id, ts_sha: sha, candidate_sha: sha, partialRun: false,',
      "  allowStaleRustBin: false, buildSha: rust ? sha : null, buildDirty: rust ? false : null, ...(rust && id === \"R10\" ? { knownDifferences: 2 } : {}), ts: \"PASS\", rust: rust ? \"PASS\" : \"NOT_RUN\",",
      '  diff: "PASS", verdict: mode === "blocked" ? "BLOCKED" : "PASS" })).join("\\n") + "\\n");',
      'process.exit(mode === "exit" ? 1 : mode === "blocked" ? 2 : 0);', "",
    ].join("\n"));
    const git = (...args: string[]): string => {
      const result = Bun.spawnSync(["git", ...args], { cwd: directory, env: fixtureGitEnv() });
      if (!result.success) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git("init", "--quiet");
    git("add", "-A");
    git("commit", "--quiet", "-m", "fixture");
    sha = git("rev-parse", "HEAD");
  });
  afterEach(() => removeTreeWithRetry(directory));

  function script(fixture: string, args: string[] = ["--rust-bin", "ocx-host"], extra: Record<string, string> = {}) {
    const summary = join(directory, "summary.md");
    const result = Bun.spawnSync([process.execPath, join(directory, "scripts", "ci", "native-parity.ts"), ...args], {
      cwd: directory, env: { ...fixtureGitEnv({ FIXTURE: fixture, FIXTURE_SHA: sha, GITHUB_STEP_SUMMARY: summary }), ...extra }, stderr: "pipe",
    });
    return { code: result.exitCode, output: result.stdout.toString(), errors: result.stderr.toString(), summary: existsSync(summary) ? readFileSync(summary, "utf8") : "" };
  }

  /** The commands GitHub's runner would act on: none between stop-commands and a line that is the marker. */
  const commands = (output: string): string[] => {
    const read: string[] = [];
    let marker: string | undefined;
    for (const line of output.split("\n")) {
      if (marker !== undefined) { if (line === "::" + marker + "::") marker = undefined; continue; }
      if (line.startsWith("::stop-commands::")) marker = line.slice("::stop-commands::".length);
      else if (line.startsWith("::")) read.push(line);
    }
    expect(marker).toBeUndefined();
    return read;
  };

  test("a full pass is reported for every check and scenario", () => {
    const result = script("");
    expect(result.code, result.output).toBe(0);
    expect(result.summary).toContain("### Native parity: passed");
    for (const name of ["upstream", "verifier"]) expect(result.summary).toContain("| " + name + " self-check | PASS |");
    for (const id of CONTROLS) expect(result.summary).toContain("| negative control " + id + " | REJECTED |");
    for (const id of SCENARIOS) expect(result.summary).toContain("| " + id + " | PASS | PASS" + (id === "R10" ? " (2 known differences) |" : " |"));
  });

  test("each failure fails the script and still leaves the whole report", () => {
    const cases: Array<[string, string]> = [
      ["upstream", "| upstream self-check | FAIL |"], ["verifier", "| verifier self-check | FAIL |"],
      ["control", "| negative control NC03 | ACCEPTED |"], ["controls-throw", "| negative control NC01 | NOT_RUN |"],
      ["no-start", "| R01 | PASS | NOT_RUN |"], ["partial", "| R09 | PASS | NOT_RUN |"], ["blocked", "| R10 | PASS | BLOCKED |"],
      // The rows are complete, and the exit code alone says that something went wrong.
      ["exit", "| R01 | PASS | PASS |"],
      ...(process.platform === "win32" ? [] : [["killed", "| R01 | PASS | NOT_RUN |"] as [string, string]]),
    ];
    for (const [fixture, line] of cases) {
      const result = script(fixture);
      expect(result.code, fixture).toBe(1);
      expect(result.summary, fixture).toContain("### Native parity: failed");
      expect(result.summary, fixture).toContain(line);
      expect(result.output, fixture).toContain("::error::");
      for (const id of [...SCENARIOS, ...CONTROLS]) expect(result.summary, fixture).toContain(id + " | ");
      writeFileSync(join(directory, "summary.md"), "");
    }
  }, 60_000);

  test("the runner reads no workflow command from what the harness prints", () => {
    const { code, output, errors } = script("commands");
    expect(code, output).toBe(0);
    for (const text of ["::error::forged\n", "::error::forged on stderr\n", "::error::forged with a found name\n"]) expect(output).toContain(text);
    // The runner reads stderr on its own, so nothing the harness prints may arrive there.
    expect(errors).toBe("");
    const groups = commands(output);
    expect(groups.filter(line => line.startsWith("::group::"))).toHaveLength(4);
    expect(groups.filter(line => !line.startsWith("::group::") && line !== "::endgroup::")).toEqual([]);
    const markers = [...output.matchAll(/^::stop-commands::([0-9a-f-]{36})$/gm)].map(match => match[1]);
    expect(new Set(markers).size).toBe(4);
    // The script's own errors still reach the runner.
    expect(commands(script("no-start").output).filter(line => line.startsWith("::error::"))).toHaveLength(13);
  });

  test.skipIf(process.platform === "win32")("a process the harness leaves behind cannot write to the log", async () => {
    // The script's output is a pipe here, so this returns only when no process holds it any more.
    const { code, output, errors } = script("late");
    expect(code, output).toBe(0);
    expect(output + errors).not.toContain("late");
    // The line was written, and it went somewhere else.
    while (!existsSync(join(directory, "late-done"))) await Bun.sleep(20);
  }, 30_000);

  test("neither the script nor the harness follows a GIT_DIR to another repository", () => {
    const result = script("", undefined, { GIT_DIR: join(directory, "elsewhere") });
    expect(result.code, result.output).toBe(0);
  });

  test("wrong arguments run nothing", () => {
    for (const args of [[], ["--rust-bin"], ["ocx-host"], ["--rust-bin", "a", "--cases", "R01"], ["--rust-bin", "a", "--allow-open-egress", "R01"]]) {
      expect(script("", args), args.join(" ")).toMatchObject({ code: 2, summary: "" });
    }
  });

  test("only the flag lets the harness run with the public network in reach", () => {
    const programs = (args: string[]) => {
      const { code, output } = script("", ["--rust-bin", "ocx-host", ...args]);
      expect(code, output).toBe(0);
      return output.split("\n").filter(line => line.startsWith("::group::") && line.includes("--allow-open-egress")).map(line => line.slice("::group::".length).split(" ")[0]);
    };
    expect(programs([])).toEqual([]);
    expect(programs(["--allow-open-egress"])).toEqual(["verifier/self-check.ts", "verifier/run-m1.ts", "verifier/run-m1.ts"]);
  });
});
