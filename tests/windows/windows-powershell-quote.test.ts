import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { windowsAdapter } from "../../desktop/scripts/installed-gate-platforms";
import { remoteWorkspacePairingCommands } from "../../gui/src/remote-workspace-command";
import { withDesktopSkewRemedy } from "../../src/cli/desktop-runtime-skew";
import { windowsDesktopAppAdapter } from "../../src/codex/desktop-app/windows";
import { buildWindowsPowerShellCodexShim } from "../../src/codex/shim-templates";
import { agyBlock } from "../../src/integrations/gateway-clients/agy";
import { quotePowerShell } from "../../src/lib/powershell-quote.mjs";
import { buildElevatedSchtasksCreateAndRunScript, buildWindowsElevatedArgumentList, resolveTrustedWindowsPowerShellExe,
  runWindowsElevatedScheduledTaskRegistration, setTrustedWindowsElevationExecutablesForTests, setWindowsElevationSpawnForTests,
  startElevatedSchtasksCreateAndRun } from "../../src/lib/windows-elevation";
import { windowsWrapperKillScript } from "../../src/lib/windows-service-wrappers";
import { manualUpdateFailureGuidance, npmUpdateFailureGuidance } from "../../src/update/update-failure-guidance.mjs";
import { repoPowerShellValues, unquotedPowerShellValues } from "../helpers/powershell-values";
import { repoPath, repoRoot } from "../helpers/repo-root";

const MARKS = "'\u2018\u2019\u201a\u201b";
// A dollar sign and a backtick have a meaning only between double quotation marks.
const PLAIN = "C:\\Users\\OBrien", QUOTED = "C:\\Users\\O" + MARKS + "Brien $HOME $(1) `n " + MARKS;
/** The last argument is the script. */
type Script = (home: string) => { text: string; values: string[] };

const platform = process.platform;
afterEach(() => {
  setWindowsElevationSpawnForTests(null); setTrustedWindowsElevationExecutablesForTests(null);
  Object.defineProperty(process, "platform", { configurable: true, value: platform });
});
/** What would be handed to PowerShell. Nothing is started. */
function handedOver(start: () => unknown): string {
  let script = "";
  setTrustedWindowsElevationExecutablesForTests({ powershell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", schtasks: "C:\\Windows\\System32\\schtasks.exe" });
  setWindowsElevationSpawnForTests((_command, args) => {
    script = args.at(-1)!;
    const child = Object.assign(new EventEmitter(), { pid: 1, stdout: null, stderr: null });
    queueMicrotask(() => child.emit("close", 0, null));
    return child as unknown as ChildProcess;
  });
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  try { start(); } finally { Object.defineProperty(process, "platform", { configurable: true, value: platform }); }
  return script;
}
const xml = (home: string, name: string) => ({ path: home + "\\stage\\" + name, byteLength: 10, sha256: "a".repeat(64) });
const register = (home: string) => handedOver(() => runWindowsElevatedScheduledTaskRegistration("opencodex-proxy", xml(home, "register.xml"), true, xml(home, "expected.xml")));
const create = (home: string) => ["/create", "/tn", "opencodex-proxy", "/xml", home + "\\task.xml", "/f"];
const inner = (home: string) => buildElevatedSchtasksCreateAndRunScript("C:\\Windows\\System32\\schtasks.exe", create(home), ["/run"], ["/delete"]);

const scripts: Record<string, Script> = {
  "one value": home => ({ text: "$p = " + quotePowerShell(home), values: [home] }),
  "task registration": home => ({ text: register(home), values: [home + "\\stage", home + "\\stage\\register.xml", home + "\\stage\\expected.xml"] }),
  "task registration, encoded part": home => ({ text: Buffer.from(/-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(register(home))![1]!, "base64").toString("utf16le"),
    values: [home + "\\stage\\register.xml", home + "\\stage\\expected.xml"] }),
  "task creation": home => ({ text: handedOver(() => startElevatedSchtasksCreateAndRun("C:\\Windows\\System32\\schtasks.exe", create(home), ["/run"], ["/delete"])),
    values: [buildWindowsElevatedArgumentList(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", inner(home)])] }),
  "task creation, inner part": home => ({ text: inner(home), values: [buildWindowsElevatedArgumentList(create(home))] }),
  "Codex shim": home => ({ text: buildWindowsPowerShellCodexShim(home + "\\codex.ps1", home + "\\bun.exe", home + "\\index.ts", "bundled"),
    values: [home + "\\codex.ps1", home + "\\bun.exe", home + "\\index.ts"] }),
  "wrapper search": home => ({ text: windowsWrapperKillScript([home + "\\a.cmd", home + "\\b.vbs"]), values: [home + "\\a.cmd", home + "\\b.vbs"] }),
  "agy profile": home => ({ text: agyBlock("powershell", { url: "http://127.0.0.1:1/" + home, apiKey: home }), values: ["http://127.0.0.1:1/" + home, home] }),
  "update advice": home => ({ text: manualUpdateFailureGuidance({ bin: home + "\\npm.cmd", args: ["install", "-g"], platform: "win32" })
    .find(line => line.startsWith("Then run in PowerShell: "))!.slice("Then run in PowerShell: ".length), values: [home + "\\npm.cmd"] }),
  "app start": home => {
    let text = "";
    setTrustedWindowsElevationExecutablesForTests({ powershell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" });
    windowsDesktopAppAdapter.relaunch((_file, args) => { text = args.at(-1)!; return ""; }, { id: home, root: home, relaunch: home }, {});
    return { text, values: ["shell:AppsFolder\\" + home] };
  },
  "installed app search": home => ({ text: windowsAdapter({ run() { throw new Error("nothing is run"); } } as unknown as Parameters<typeof windowsAdapter>[0]).appProcessProbe(home)!.args.at(-1)!, values: ["ExecutablePath LIKE '" + home + "%'"] }),
  "pairing command": home => ({ text: remoteWorkspacePairingCommands("ABCD-EFGH-JKLM", "https://hub.test/" + home).powershell, values: ["https://hub.test/" + home] }),
  "desktop advice": home => ({ text: withDesktopSkewRemedy({ relation: "cli-newer", cliVersion: "2.0.1", proxyVersion: "2.0.0", warning: "" }, {
    bundle: { ocx: home + "\\ocx.exe", desktop: home + "\\opencodex-desktop.exe", platform: "win32" }, liveSource: "runtime",
    ownership: { kind: "none", revision: 0 }, service: { kind: "none", revision: 0, needsRepair: false }, supervision: { kind: "none" },
  }).remedy!, values: [home + "\\ocx.exe"] }),
};

const PARSER = "$ErrorActionPreference='Stop'; foreach ($line in [Console]::In.ReadToEnd().Split([char]10)) { $line = $line.Trim(); if (!$line) { continue };"
  + " $text = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($line)); $tokens = $null; $errors = $null;"
  + " $ast = [Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors);"
  + " $nodes = $ast.FindAll({ param($n) $true }, $true); $names = @($nodes | ForEach-Object { $_.GetType().Name });"
  + " $values = @($nodes | Where-Object { $_ -is [Management.Automation.Language.StringConstantExpressionAst] } | ForEach-Object { [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($_.Value)) });"
  + " [Console]::Out.WriteLine($errors.Count.ToString() + '|' + ($names -join ',') + '|' + ($values -join ',')) }; [Console]::Out.WriteLine('VERSION|' + $PSVersionTable.PSVersion)";
/** The syntax tree of each text. The parser runs nothing. */
function parse(executable: string, texts: readonly string[]) {
  const run = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", PARSER], { encoding: "utf8", windowsHide: true,
    input: texts.map(text => Buffer.from(text, "utf16le").toString("base64")).join("\n") + "\n" });
  const lines = run.stdout.trim().split(/\r?\n/);
  expect({ status: run.status, error: run.stderr, lines: lines.length }).toEqual({ status: 0, error: "", lines: texts.length + 1 });
  console.log("parsed with PowerShell " + lines.pop()!.split("|")[1]);
  return lines.map(line => {
    const [errors, nodes, values] = line.split("|");
    return { errors: Number(errors), nodes, values: values!.split(",").map(value => Buffer.from(value, "base64").toString("utf16le")) };
  });
}

describe("values in PowerShell commands", () => {
  test("each kind of quotation mark is doubled, and nothing else changes", () => {
    expect(quotePowerShell("C:\\Users\\O\u2019Brien")).toBe("'C:\\Users\\O\u2019\u2019Brien'");
    expect(quotePowerShell(MARKS)).toBe("'''\u2018\u2018\u2019\u2019\u201a\u201a\u201b\u201b'");
    expect(quotePowerShell("a \"b\" \u201cc\u201d $d `e` \u2017\u201c")).toBe("'a \"b\" \u201cc\u201d $d `e` \u2017\u201c'");
    expect(quotePowerShell("")).toBe("''");
  });

  const powerShell = process.platform === "win32" ? resolveTrustedWindowsPowerShellExe() : Bun.which("pwsh");
  test.skipIf(!powerShell)("PowerShell reads a folder with every quotation mark as text, in every command", () => {
    const names = Object.keys(scripts), plain = names.map(name => scripts[name]!(PLAIN)), quoted = names.map(name => scripts[name]!(QUOTED));
    const trees = parse(powerShell!, [...plain, ...quoted].map(script => script.text));
    names.forEach((name, i) => {
      const before = trees[i]!, after = trees[names.length + i]!;
      expect({ name, errors: [before.errors, after.errors] }).toEqual({ name, errors: [0, 0] });
      expect({ name, nodes: after.nodes }).toEqual({ name, nodes: before.nodes });
      for (const value of quoted[i]!.values) expect({ name, found: after.values.includes(value) }).toEqual({ name, found: true });
    });
  }, 60_000);

  test("only a version or a tag gets into the advice after a failed update", () => {
    const advice = (version: string) => npmUpdateFailureGuidance({ pkgName: "@bitkyc08/opencodex", version, tag: "latest", platform: "win32" }).lines.find(line => line.includes("npm install"))!.replaceAll("'", "");
    for (const version of ["2.100.30", "2.100.30-preview.20261221.1", "3.0.0-rc.1+build.5", "preview"]) expect(advice(version)).toEndWith("@bitkyc08/opencodex@" + version);
    for (const version of ["2.1.0 x", "2.1.0\n3.0.0", "O\u2019Brien", "2.1", "' + '"]) expect(advice(version)).toEndWith("@bitkyc08/opencodex@latest");
  });
});

/** Doubling the plain mark by hand is how a value is quoted for PowerShell without the shared function. */
const BY_HAND = /\.replace(?:All)?\(\s*(?:\/'\/g?|"'"|`'`|'\\'')\s*,[^\n]*?(?:"''"|`''`|'\\'\\'')|\.split\(\s*["'`]'["'`]\s*\)\s*\.join\(\s*["'`]''["'`]/;
test("no file doubles quotation marks for PowerShell by hand", () => {
  for (const line of ["v.split(\"'\").join(\"''\")", 'value.replace(/\'/g, "\'\'")', 'value.replaceAll("\'", "\'\'")', 'value.replaceAll("\'", windows ? "\'\'" : x)', "v.replace(/'/g, '\\'\\'')"]) expect(line).toMatch(BY_HAND);
  const found: string[] = [];
  let read = 0;
  for (const root of ["src", "bin", "gui/src", "desktop", "scripts"]) for (const item of readdirSync(repoPath(root), { recursive: true, withFileTypes: true })) {
    const path = join(item.parentPath, item.name), name = relative(repoRoot(), path).replaceAll("\\", "/");
    if (!item.isFile() || !/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(item.name) || /(?:^|\/)(?:node_modules|dist|target)\//.test(name)) continue;
    read++;
    readFileSync(path, "utf8").split("\n").forEach((line, i) => { if (BY_HAND.test(line)) found.push(name + ":" + (i + 1)); });
  }
  expect(read).toBeGreaterThan(1_000);
  expect(found, "Use quotePowerShell from src/lib/powershell-quote.mjs").toEqual([]);
});

/**
 * Values that reach a text that looks like PowerShell without the shared function, and why that is right.
 * A new one belongs here only if it cannot contain a quotation mark, or if the text is not PowerShell.
 */
const PLAIN_VALUES: Record<string, Record<string, readonly string[]>> = {
  "a number": {
    "src/codex/app-server-processes.ts": ["pid"], "src/codex/prompt-lock-owner.ts": ["pid"], "src/config/process-state.ts": ["pid"], "src/update/selector.mjs": ["pid"],
    "src/server/recorded-pid-identity.ts": ["pid"], "src/service/desktop-supervision.mjs": ["pid"], "src/codex/desktop-app/windows.ts": ["current", "root.pid"],
    "src/service/windows-process-evidence.ts": ["ownerCutoffMs"], "src/lib/windows-elevation.ts": ["xml.byteLength", "expectedExisting!.byteLength"],
    "src/link/remote-windows.ts": ["bytes.length", "port", "budget"], "desktop/scripts/installed-gate-platforms.ts": ["pid"],
  },
  "numbers joined to a filter": { "src/codex/app-server-processes.ts": ["filter"], "scripts/test-run-lock.ts": ["filter"] },
  "base64, or the packed alphabet, which has no quotation mark": {
    "src/service/windows-process-evidence.ts": ["paths.join(\"','\")"], "src/link/remote-windows.ts": ["packed"],
    "src/claude/intercept/picker-trust-windows.ts": ["encoded"], "src/claude/intercept/local-ca-windows.ts": ["encodedPath"],
    "src/update/directory-identity.mjs": ["encoded.join(\",\")"],
  },
  "checked against a fixed pattern or a fixed choice right before": {
    "src/link/remote-windows.ts": ["path", "proofHeader", "cmd.lacksMarker", "lacks", "b", "minimum"],
    "src/claude/intercept/picker-trust-windows.ts": ["subjectLikePattern()"],
  },
  "quoted by the shared function where it is made": {
    "src/cli/doctor-codex-update.ts": ["quoted(path, probes.platform)"],
    "src/codex/app-server-processes.ts": ["basenameMatch", "codeModeMatch"], "src/codex/shim-templates.ts": ["internalCommands", "valueOptions", "cliArgs"],
    "src/lib/windows-service-wrappers.ts": ["paths.map(quotePowerShell).join(\", \")"], "src/claude/intercept/picker-trust-windows.ts": ["host"],
    "src/service/windows-process-evidence.ts": ['loadSystemPowerShellModules("Microsoft.PowerShell.Utility", "CimCmdlets")'],
    "src/codex/windows-store-codex.ts": ['loadSystemPowerShellModules("Microsoft.PowerShell.Management", "Microsoft.PowerShell.Utility", "Appx")'],
    "scripts/codex-queue.test.mjs": ["args.map((arg, index) => flagPositions.has(index) ? arg : quotePowerShell(arg)).join(' ')"],
  },
  "a fixed part of a script": {
    "src/codex/user-identity.ts": ["signature"], "src/service/desktop-runtime.ts": ["hives"],
    "src/claude/intercept/picker-trust-windows.ts": ["currentUserRootStore()"], "src/lib/env-command.ts": ["variable", "command"],
    "src/link/remote-windows.ts": ["sweep", "run", "overwriteEphemeral", "ephemeral", "clock"],
  },
  "a whole script or expression: the values in it are checked where it is written": {
    "src/codex/user-identity.ts": ["expression"], "src/link/remote-windows.ts": ["script"],
  },
  "not PowerShell: a POSIX script, a tool description or a message": {
    "src/codex/shim-templates.ts": ["shQuote(CODEX_SHIM_REENTRY_DIAGNOSTIC)", "shQuote(tokenFile)", "shQuote(bunRuntimeSource)", "shQuote(bunPath)",
      "shQuote(CODEX_SHIM_ENSURE_FAILED_DIAGNOSTIC)", "shQuote(realCodexPath)"],
    "src/claude/shell-tier-fallback.ts": ["CLAUDE_CODE_TIER_FILLS.minClaudeCode", "held.join(\" || \")", "major", "minor", "patch",
      "tiers.map((tier, index) => ` if ${held[index]}; then export ${tier.name}=${quote(tier.older)}; fi`).join(\"\\n\")"],
    "src/link/ssh-argv.ts": ["cmd.launcher", "overwriteEphemeral", "major", "minor", "patch", "cmd.lacksMarker", "ephemeral", "kind", "entry", "clock"],
    "src/update/selector.mjs": ["PRIVATE_VARIABLES.slice(1).map(name => name.toLowerCase())", "quote(home + \"/update\")", "runtimes.join(\" \")", "quote(nodePath)", "quote(home + \"/update/selector.mjs\")", "start", "quote(home + \"/update/safe-mode.mjs\")", "target", "quote(log)", "existing"],
    "src/update/job.ts": ["detail"], "src/adapters/cursor/tool-guidance.ts": ["shellBridgeLabel", "quotedNames(structuredEditNames)"],
    "src/adapters/m365-copilot/fenced.ts": ["shell.function.name", "longWrite"],
  },
};

test("the search finds a value that is put in without the shared function", () => {
  const found = (text: string) => unquotedPowerShellValues("a.ts", text).map(({ value }) => value);
  // The only sign of PowerShell in this file stands behind a quotation mark.
  expect(found('run(`& "${app}" stop`)')).toEqual(["app"]);
  expect(found("run(`Start-Process 'shell:AppsFolder\\\\${install.relaunch}'`)")).toEqual(["install.relaunch"]);
  expect(found("run(\"Remove-Item -LiteralPath '\" + path + \"' -Force\")")).toEqual(["path"]);
  expect(found("run(String.raw\`$p = '${home}\\\\x'\`)")).toEqual(["home"]);
  expect(found("run(\"$p = \" + (windows ? path : other) + \"; exit $p\")")).toEqual(["path", "other"]);
  expect(found("run([\"Get-Process\", name].join(\" \"))")).toEqual(["name"]);
  expect(found("run([\"$p = 1\", ...(all ? [\"Remove-Item \" + path] : []), ...more].filter(Boolean).join(\"; \"))")).toEqual(["path", "more"]);
  expect(found("run(\"Get-Process \".concat(name, \" | Stop-Process\"))")).toEqual(["name"]);
  expect(found("run([\"Get-Process\", quotePowerShell(name)].join(\" \")); spawn(\"powershell\", [\"-Command\", script])")).toEqual([]);
  expect(found("run(\"$p = \" + quotePowerShell(path)); run(\`exit ${CODE}; $a = 1\`); say(\`Hello ${name}\`)")).toEqual([]);
});

test("every value in a PowerShell text goes through the shared function or is listed with a reason", () => {
  const { files, values } = repoPowerShellValues();
  expect(files).toBeGreaterThan(1_000);
  const listed = new Set(Object.values(PLAIN_VALUES).flatMap(places => Object.entries(places).flatMap(([file, names]) => names.map(name => file + " " + name))));
  const seen = new Set(values.map(({ file, value }) => file + " " + value));
  expect(values.filter(({ file, value }) => !listed.has(file + " " + value)), "Use quotePowerShell from src/lib/powershell-quote.mjs").toEqual([]);
  expect([...listed].filter(entry => !seen.has(entry)), "No longer in the code: remove it from the list").toEqual([]);
});
