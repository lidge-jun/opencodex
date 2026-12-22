import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remotePinnedSyncArgv } from "../../src/link/ssh-argv";
import { recordServingRuntime } from "../../src/config/serving-runtimes";
import { POWERSHELL_ENCODED_MAX, powershellArgv, windowsScriptData, windowsScriptHelperSource, windowsInflatedScript } from "../../src/link/remote-windows";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function isolatedArgv(): string[] {
  const argv = remotePinnedSyncArgv("lnk_0123456789abcdef", "posix");
  argv[2] = argv[2]!.replace('export PATH="$PATH:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"', 'export PATH="$PATH"').replace('"/Applications/OpenCodex.app/Contents/MacOS/ocx"', '"$HOME/missing-app"').replace('"/usr/bin/ocx"', '"$HOME/missing-system"');
  return argv;
}
function toolDir(home: string): string {
  const bin = join(home, "bin"); mkdirSync(bin);
  for (const command of ["sh", "mktemp", "sleep", "cat", "awk", "dd", "wc", "rm", "stat", "id", "readlink"]) {
    const executable = Bun.which(command);
    if (!executable) throw new Error(`Required test tool not found on PATH: ${command}`);
    symlinkSync(executable, join(bin, command));
  }
  // Recorded runtime fixtures exercise Linux policy on either POSIX test host.
  writeFileSync(join(bin, "uname"), "#!/bin/sh\nprintf 'Linux\\n'\n", { mode: 0o755 });
  return bin;
}
function run(version: string) {
  const home = mkdtempSync(join(tmpdir(), "ocx-fanout-test-")); dirs.push(home);
  const bin = toolDir(home);
  const dir = join(home, ".opencodex-desktop", "bin"); mkdirSync(dir, { recursive: true });
  const executable = join(dir, "ocx");
  writeFileSync(executable, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$HOME/calls"\nif [ "$1" = --version ]; then printf '%s\\n' '${version}'; exit 0; fi\nprintf 'synced\\n'\n`);
  chmodSync(executable, 0o755);
  const started = Date.now();
  const proc = Bun.spawnSync(isolatedArgv(), { env: { HOME: home, OPENCODEX_HOME: join(home, "ocx-home"), CODEX_HOME: join(home, "codex-home"), TMPDIR: home, PATH: bin }, stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString(), calls: readFileSync(join(home, "calls"), "utf8"), elapsed: Date.now() - started, remaining: readdirSync(home).filter(name => name.startsWith("ocx-fanout.")) };
}
test.skipIf(process.platform === "win32").each([["2.93.0", 0], ["2.92.9", 121]] as const)("keeps the version capture private and removes it after %s", (version, expectedExit) => {
  const home = mkdtempSync(join(tmpdir(), "ocx-fanout-private-")); dirs.push(home);
  const bin = toolDir(home), desktop = join(home, ".opencodex-desktop", "bin");
  mkdirSync(desktop, { recursive: true });
  const realMktemp = Bun.which("mktemp"), realLn = Bun.which("ln"), realLs = Bun.which("ls");
  if (!realMktemp || !realLn || !realLs) throw new Error("mktemp, ln and ls are required for the private capture regression");
  unlinkSync(join(bin, "mktemp")); symlinkSync(realLn, join(bin, "ln")); symlinkSync(realLs, join(bin, "ls"));
  writeFileSync(join(home, "victim"), "untouched");
  writeFileSync(join(bin, "mktemp"), '#!/bin/sh\np=$("$REAL_MKTEMP" "$@") || exit 1\nprintf "%s" "$p" > "$HOME/created"\nif [ -d "$p" ]; then ls -ld "$p" > "$HOME/mode"; fi\nln -s "$HOME/victim" "$p.ready"\nprintf "%s\\n" "$p"\n', { mode: 0o755 });
  writeFileSync(join(desktop, "ocx"), `#!/bin/sh\nif [ "$1" = --version ]; then sleep 0.1; printf '%s\\n' '${version}'; else printf 'synced\\n'; fi\n`, { mode: 0o755 });
  const child = Bun.spawnSync(isolatedArgv(), { env: { HOME: home, OPENCODEX_HOME: join(home, "ocx-home"), CODEX_HOME: join(home, "codex-home"), TMPDIR: home, PATH: bin, REAL_MKTEMP: realMktemp }, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(expectedExit);
  expect(readFileSync(join(home, "victim"), "utf8")).toBe("untouched");
  expect(readFileSync(join(home, "mode"), "utf8").slice(0, 10)).toBe("drwx------");
  expect(existsSync(readFileSync(join(home, "created"), "utf8"))).toBe(false);
});
test.skipIf(process.platform === "win32").each(["2.93.0", "2.93.0+build.5"])("pins the selected %s executable", version => {
  const result = run(version);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe(`ocx-fanout:selected:${version}\n`);
  expect(result.calls).toBe("--version\nsync --expect-link lnk_0123456789abcdef --json\n");
  expect(result.elapsed).toBeLessThan(2000);
  expect(result.remaining).toEqual([]);
});
test.skipIf(process.platform === "win32").each(["2.92.9+build", "2.93.0-preview.1"])("refuses %s before sync", version => {
  const result = run(version);
  expect(result.code).toBe(121);
  expect(result.stderr.trim()).toBe("ocx-fanout:child-ocx-lacks-expect-link");
  expect(result.calls).toBe("--version\n");
  expect(result.remaining).toEqual([]);
});
test.skipIf(process.platform === "win32")("rejects unknown versions and preserves the executable's prefix", () => {
  const invalid = run("2.93.0-01");
  expect(invalid.code).toBe(121);
  expect(invalid.stderr.trim()).toBe("ocx-fanout:child-ocx-version-unknown");
  expect(invalid.calls).toBe("--version\n");
  expect(run("opencodex 2.93.0+build.5").stderr).toBe("ocx-fanout:selected:2.93.0+build.5\n");
});
test("Windows pinned script fits the SSH budget and carries the contained argv", () => {
  const argv = remotePinnedSyncArgv("lnk_0123456789abcdef", "windows");
  expect(argv[5]!.length).toBeLessThanOrEqual(POWERSHELL_ENCODED_MAX);
  const script = Buffer.from(argv[5]!, "base64").toString("utf16le");
  expect(windowsScriptData(script)).toEqual({ args: ["sync", "--expect-link", "lnk_0123456789abcdef", "--json"] });
  expect(windowsScriptHelperSource(script)).toContain("public static string V(");
  expect(windowsScriptHelperSource(script)).toContain("n>256?null");
});

test.skipIf(process.platform === "win32")("POSIX wrapper puts the stdout delimiter immediately before the pinned sync output", () => {
  expect(run("2.93.0").stdout).toBe("ocx-fanout:stdout-begin\nsynced\n");
});

test("Windows wrapper emits the stdout delimiter before Invoke-Native", () => {
  const argv = remotePinnedSyncArgv("lnk_0123456789abcdef", "windows");
  expect(argv[5]!.length).toBeLessThanOrEqual(POWERSHELL_ENCODED_MAX);
  const outer = Buffer.from(argv[5]!, "base64").toString("utf16le");
  const packed = /\$ocxPacked='([^']+)'/.exec(outer)?.[1];
  expect(packed).toBeDefined();
  const script = windowsInflatedScript(outer);
  expect(script).toContain("[Console]::Out.WriteLine('ocx-fanout:stdout-begin');Invoke-Native $x (@(A $x)+@($d.args))");
});

test.skipIf(process.platform === "win32")("an overflowing version writer that exits zero falls through", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-fanout-overflow-")); dirs.push(home);
  const desktop = join(home, ".opencodex-desktop", "bin"), bin = toolDir(home); mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, "ocx"), '#!/bin/sh\necho "$*" >> "$HOME/first"\nif [ "$1" = --version ]; then trap "" XFSZ; printf 2.93.0; i=0; while [ "$i" -lt 300 ]; do printf "\\n"; i=$((i+1)); done; exit 0; fi\necho wrong\n', { mode: 0o755 });
  writeFileSync(join(bin, "ocx"), '#!/bin/sh\necho "$*" >> "$HOME/second"\nif [ "$1" = --version ]; then echo 2.93.0; else echo synced; fi\n', { mode: 0o755 });
  const child = Bun.spawn(isolatedArgv(), { env: { HOME: home, OPENCODEX_HOME: join(home, "ocx-home"), CODEX_HOME: join(home, "codex-home"), TMPDIR: home, PATH: bin }, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(readFileSync(join(home, "first"), "utf8")).toBe("--version\n");
  expect(readFileSync(join(home, "second"), "utf8")).toBe("--version\nsync --expect-link lnk_0123456789abcdef --json\n");
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "ocx-fanout:stdout-begin\nsynced\n", stderr: "ocx-fanout:selected:2.93.0\n" });
  expect(windowsScriptHelperSource(Buffer.from(remotePinnedSyncArgv("lnk_0123456789abcdef", "windows")[5]!, "base64").toString("utf16le"))).toContain("n>256?null");
});

// Every Windows run starts PowerShell, which compiles the job helper before it probes anything, so
// one run costs seconds on a busy runner. The cases share one compiled fixture and each has its own
// test, and a fallback's time is measured against a normal run in the same test: the fixture
// sleeps 30 s, so a missing probe bound still fails, while runner load alone does not. Each run
// has a hard limit that names the stalled case instead of timing out the whole file. The version
// probe runs outside the kill-on-close job, so a stalled run is ended as a whole tree, and any
// fixture still running from the shared home is stopped before the home is removed.
describe.skipIf(process.platform !== "win32")("Windows bounds version probes and runs the selected pinned command", () => {
  const RUN_LIMIT_MS = 45_000;
  const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const stopFixtures = (root: string) => {
    // tmpdir() can be an 8.3 short path (C:\\Users\\RUNNER~1\\...) while ExecutablePath is the long one.
    let long = root;
    try { long = realpathSync.native(root); } catch { /* keep the given form */ }
    const prefixes = [...new Set([root, long])].map(path => `'${(path.endsWith("\\") ? path : path + "\\").replaceAll("'", "''")}'`).join(",");
    Bun.spawnSync(powershellArgv(`$p=@(${prefixes});Get-CimInstance Win32_Process | Where-Object { $e=$_.ExecutablePath; $e -and ($p | Where-Object { $e.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`), { stdout: "ignore", stderr: "ignore", timeout: 10_000 });
  };
  const selected = (version: string) => ({ actual: 0, err: `ocx-fanout:selected:${version}`, out: "ocx-fanout:stdout-begin\nsync|--expect-link|lnk_0123456789abcdef|--json" });
  let home = "", executable = "", managed = "";
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "ocx-fanout-windows-"));
    const dir = join(home, ".opencodex-desktop", "bin"); mkdirSync(dir, { recursive: true });
    executable = join(dir, "ocx.exe");
    const source = 'using System;using System.IO;using System.Reflection;using System.Threading;public static class Program{public static int Main(string[] a){string p=Assembly.GetExecutingAssembly().Location,m=Environment.GetEnvironmentVariable("OCX_FIXTURE_MODE"),log=Environment.GetEnvironmentVariable("OCX_FIXTURE_LOG");File.AppendAllText(log,p+"|"+string.Join("|",a)+"\\n");bool first=p.IndexOf(".opencodex-desktop",StringComparison.OrdinalIgnoreCase)>=0;if(a.Length==1&&a[0]=="--version"){if(first&&m=="broken")return 17;if(first&&m=="hang"){Thread.Sleep(30000);return 1;}if(first&&m=="overflow"){Console.Write(new string(\u0027x\u0027,256));Console.Out.Flush();Thread.Sleep(100);Console.Write("x");Console.Out.Flush();Thread.Sleep(30000);return 1;}if(first&&m=="fragment"){Console.Write("2.93.");Console.Out.Flush();Thread.Sleep(30);Console.WriteLine("0");return 0;}Console.WriteLine(Environment.GetEnvironmentVariable("OCX_FIXTURE_VERSION"));return 0;}Console.WriteLine(string.Join("|",a));return 0;}}';
    const compile = Bun.spawn(powershellArgv(`Add-Type -TypeDefinition '${source.replaceAll("'", "''")}' -OutputAssembly '${executable.replaceAll("'", "''")}' -OutputType ConsoleApplication`), { stdout: "pipe", stderr: "pipe" });
    const [compiled, compileErr] = await Promise.all([compile.exited, new Response(compile.stderr).text(), new Response(compile.stdout).text()]);
    expect({ compiled, compileErr }).toEqual({ compiled: 0, compileErr: "" });
    managed = join(home, ".local", "share", "goat", "opencodex", "current", "ocx.exe");
    mkdirSync(join(home, ".local", "share", "goat", "opencodex", "current"), { recursive: true });
    copyFileSync(executable, managed);
  }, 60_000);
  afterAll(() => {
    if (!home) return;
    stopFixtures(home);
    removeTreeWithRetry(home);
  });
  const run = async (version: string, mode = "") => {
    const log = join(home, "calls"); writeFileSync(log, "");
    const started = Date.now();
    const child = Bun.spawn(remotePinnedSyncArgv("lnk_0123456789abcdef", "windows"), {
      env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: home, ProgramFiles: home, PATH: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0"), OPENCODEX_HOME: join(home, "ocx-home"), CODEX_HOME: join(home, "codex-home"), OCX_FIXTURE_VERSION: version, OCX_FIXTURE_MODE: mode, OCX_FIXTURE_LOG: log },
      stdout: "pipe", stderr: "pipe",
    });
    const outText = new Response(child.stdout).text(), errText = new Response(child.stderr).text();
    let timedOut = false;
    // taskkill /T walks the tree while PowerShell is still the parent of the probe it started. The
    // timer is cleared the moment PowerShell exits, so it never names a PID that may be reused.
    const limit = setTimeout(() => {
      timedOut = true;
      Bun.spawnSync([join(system32, "taskkill.exe"), "/PID", String(child.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore", timeout: 10_000 });
    }, RUN_LIMIT_MS);
    const actual = await child.exited.finally(() => clearTimeout(limit));
    // A descendant that outlived PowerShell can still hold its pipes; stop the fixtures so they close.
    const drain = setTimeout(() => stopFixtures(home), 5_000);
    const [out, err] = await Promise.all([outText, errText]).finally(() => clearTimeout(drain));
    const elapsed = Date.now() - started;
    if (timedOut) throw new Error(`the pinned sync run (${mode || "normal"}, ${version}) did not finish within ${RUN_LIMIT_MS} ms`);
    return { actual, out: out.replaceAll("\r\n", "\n").trim(), err: err.trim(), calls: readFileSync(log, "utf8"), elapsed };
  };
  test("selects an eligible version and refuses one that lacks --expect-link", async () => {
    const { actual, out, err } = await run("2.93.0+build.5");
    expect({ actual, out, err }).toEqual(selected("2.93.0+build.5"));
    const old = await run("2.92.9+build");
    expect({ actual: old.actual, out: old.out, err: old.err }).toEqual({ actual: 121, out: "", err: "ocx-fanout:child-ocx-lacks-expect-link" });
  }, 120_000);
  test("reads a version written in pieces", async () => {
    expect(await run("2.93.0", "fragment")).toMatchObject(selected("2.93.0"));
  }, 60_000);
  // broken exits 17; overflow writes past the 256-character cap and then sleeps 30 s; hang sleeps
  // 30 s. The probe gives up after ten seconds, so hang may add that much over the baseline.
  test.each([["broken", 9_000], ["overflow", 9_000], ["hang", 20_000]] as const)("falls past a %s version writer to the next candidate within the probe bound", async (mode, slackMs) => {
    const baseline = await run("2.93.0");
    expect(baseline).toMatchObject(selected("2.93.0"));
    const result = await run("2.93.0", mode);
    expect(result).toMatchObject(selected("2.93.0"));
    expect(result.calls).toContain(`${executable}|--version`);
    expect(result.calls).not.toContain(`${executable}|sync`);
    expect(result.calls).toContain(`${managed}|sync|--expect-link|lnk_0123456789abcdef|--json`);
    expect(result.elapsed - baseline.elapsed).toBeLessThan(slackMs);
  }, 120_000);
});

test.skipIf(process.platform === "win32")("a version command that exits nonzero falls through without being synced", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-fanout-fallthrough-")); dirs.push(home);
  const desktop = join(home, ".opencodex-desktop", "bin"), bin = toolDir(home); mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, "ocx"), '#!/bin/sh\necho "$*" >> "$HOME/first"\necho 2.93.0\nexit 17\n', { mode: 0o755 });
  writeFileSync(join(bin, "ocx"), '#!/bin/sh\necho "$*" >> "$HOME/second"\nif [ "$1" = --version ]; then echo 2.93.0; else echo synced; fi\n', { mode: 0o755 });
  const child = Bun.spawn(isolatedArgv(), { env: { HOME: home, OPENCODEX_HOME: join(home, "ocx-home"), CODEX_HOME: join(home, "codex-home"), TMPDIR: home, PATH: bin }, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "ocx-fanout:stdout-begin\nsynced\n", stderr: "ocx-fanout:selected:2.93.0\n" });
  expect(readFileSync(join(home, "first"), "utf8")).toBe("--version\n");
  expect(readFileSync(join(home, "second"), "utf8")).toBe("--version\nsync --expect-link lnk_0123456789abcdef --json\n");
});

test.skipIf(process.platform === "win32")("a missing version parser refuses without preceding shell diagnostics", () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-fanout-no-awk-")); dirs.push(home);
  const bin = toolDir(home); unlinkSync(join(bin, "awk"));
  const desktop = join(home, ".opencodex-desktop", "bin"); mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, "ocx"), '#!/bin/sh\necho 2.93.0\n', { mode: 0o755 });
  const child = Bun.spawnSync(isolatedArgv(), { env: { HOME: home, OPENCODEX_HOME: join(home, "ocx-home"), CODEX_HOME: join(home, "codex-home"), TMPDIR: home, PATH: bin }, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(121);
  expect(child.stderr.toString()).toBe("ocx-fanout:child-ocx-version-unknown\n");
});

test.skipIf(process.platform === "win32")("a version writer ignoring signals is killed and the next candidate is selected", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-fanout-watchdog-")); dirs.push(home);
  const desktop = join(home, ".opencodex-desktop", "bin"), bin = toolDir(home);
  mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, "ocx"), '#!/bin/sh\nprintf "%s" $$ > "$HOME/writer.pid"\ntrap "" PIPE XFSZ\nwhile :; do printf "01234567890123456789"; done\n', { mode: 0o755 });
  writeFileSync(join(bin, "ocx"), '#!/bin/sh\nif [ "$1" = --version ]; then echo 2.93.0; else echo synced; fi\n', { mode: 0o755 });
  // The kill path is the subject here, not the ten-second budget: run the same script with a one-second
  // watchdog, and keep the shipped budget pinned so a shortened production deadline still fails.
  const argv = isolatedArgv();
  expect(argv[2]!.split("( sleep 10 & timer=$!;").length).toBe(2);
  argv[2] = argv[2]!.replace("( sleep 10 & timer=$!;", "( sleep 1 & timer=$!;");
  const started = Date.now();
  const child = Bun.spawn(argv, { env: { HOME: home, OPENCODEX_HOME: join(home, "ocx-home"), CODEX_HOME: join(home, "codex-home"), TMPDIR: home, PATH: bin }, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "ocx-fanout:selected:2.93.0\n" });
  expect(stdout).toBe("ocx-fanout:stdout-begin\nsynced\n");
  // The writer was stopped by the watchdog, not by finishing early.
  expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
  const pid = Number(readFileSync(join(home, "writer.pid"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
  expect(readdirSync(home).filter(name => name.startsWith("ocx-fanout."))).toEqual([]);
}, 15000);

test.skipIf(process.platform === "win32").each([["2.99.0", 0], ["2.92.0", 121]] as const)("pins the served package install (%s) ahead of a Desktop copy (#8359)", (version, expectedExit) => {
  const home = mkdtempSync(join(tmpdir(), "ocx-fanout-served-")); dirs.push(home);
  const bin = toolDir(home);
  const desktop = join(home, ".opencodex-desktop", "bin"); mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, "ocx"), "#!/bin/sh\nprintf 'desktop %s\\n' \"$*\" >> \"$HOME/calls\"\nif [ \"$1\" = --version ]; then printf '2.99.0\\n'; fi\n", { mode: 0o755 });
  const pkg = join(home, "npm prefix", "opencodex"); mkdirSync(pkg, { recursive: true });
  const bun = join(pkg, "bun"), cli = join(pkg, "index.ts");
  writeFileSync(bun, `#!/bin/sh\nprintf 'served %s\\n' "$*" >> "$HOME/calls"\nif [ "$2" = --version ]; then printf 'opencodex %s\\n' '${version}'; exit 0; fi\nprintf 'synced\\n'\n`, { mode: 0o755 });
  writeFileSync(cli, "// entry\n");
  recordServingRuntime({ command: [bun, cli], version: "2.99.0", servedAt: "2026-11-09T00:00:00.000Z" }, join(home, "ocx-home"));
  const proc = Bun.spawnSync(isolatedArgv(), { env: { HOME: home, OPENCODEX_HOME: join(home, "ocx-home"), CODEX_HOME: join(home, "codex-home"), TMPDIR: home, PATH: bin }, stdout: "pipe", stderr: "pipe" });
  expect(proc.exitCode).toBe(expectedExit);
  const calls = readFileSync(join(home, "calls"), "utf8");
  // The served install's own version gates the sync; an old serving install is refused, never
  // replaced by a different binary that happens to be newer.
  expect(calls).toBe(expectedExit === 0
    ? `served ${cli} --version\nserved ${cli} sync --expect-link lnk_0123456789abcdef --json\n`
    : `served ${cli} --version\n`);
  if (expectedExit === 0) expect(proc.stdout.toString()).toBe("ocx-fanout:stdout-begin\nsynced\n");
});

