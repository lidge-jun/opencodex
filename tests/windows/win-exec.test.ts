import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWindowsCodexShim } from "../../src/codex/shim-templates";
import {
  commandInvocation,
  escapeCmdArg,
  escapeCmdCommand,
  resolveWindowsCommand,
  shellInvocation,
} from "../../src/lib/win-exec";
import { writeCmdShim } from "../helpers/fake-cli";
import { removeTreeWithRetry } from "../helpers/remove-tree";

describe("escapeCmdArg / escapeCmdCommand (cross-spawn parity)", () => {
  test("plain token is quoted, with the quotes themselves caret-escaped", () => {
    expect(escapeCmdArg("abc")).toBe('^"abc^"');
  });

  test("spaces and quotes are caret-escaped inside the quoted arg", () => {
    expect(escapeCmdArg("hello world")).toBe('^"hello^ world^"');
    expect(escapeCmdArg('a"b')).toBe('^"a\\^"b^"');
  });

  test("trailing backslashes are doubled so the closing quote survives", () => {
    expect(escapeCmdArg("C:\\dir\\")).toBe('^"C:\\dir\\\\^"');
  });

  test("percent and shell metacharacters are caret-escaped", () => {
    expect(escapeCmdArg("50%")).toBe('^"50^%^"');
    expect(escapeCmdArg("a&b")).toBe('^"a^&b^"');
  });

  test("a caret behind each percent keeps cmd.exe from expanding %NAME:a=b%", () => {
    expect(escapeCmdArg("%PATH:C=D%")).toBe('^"^%^PATH:C=D^%^"');
    expect(escapeCmdArg("%PATH%", true)).toBe('^^^"^^^%^^PATH^^^%^^^"');
    expect(escapeCmdCommand("C:\\%PATH:C=D%\\x.cmd")).toBe("C:\\^%^PATH:C=D^%^\\x.cmd");
  });

  test("double escaping (cmd shims) escapes the carets again", () => {
    expect(escapeCmdArg("a b", true)).toBe('^^^"a^^^ b^^^"');
  });

  test("command token is escaped without quoting", () => {
    expect(escapeCmdCommand("C:\\npm\\claude.cmd")).toBe("C:\\npm\\claude.cmd");
    expect(escapeCmdCommand("we ird.cmd")).toBe("we^ ird.cmd");
  });
});

describe("resolveWindowsCommand", () => {
  const env = { PATH: "C:\\bin;D:\\tools", PATHEXT: undefined } as Record<string, string | undefined>;

  test("bare name resolves through PATH x PATHEXT (win32 grammar)", () => {
    const exists = (p: string) => p === "D:\\tools\\claude.cmd";
    expect(resolveWindowsCommand("claude", { env, exists })).toBe("D:\\tools\\claude.cmd");
  });

  test(".exe beats .cmd via PATHEXT order in the same dir", () => {
    const exists = (p: string) => p === "C:\\bin\\codex.exe" || p === "C:\\bin\\codex.cmd";
    expect(resolveWindowsCommand("codex", { env, exists })).toBe("C:\\bin\\codex.exe");
  });

  test("explicit extension / separators / absolute prefixes short-circuit", () => {
    const exists = () => { throw new Error("must not probe"); };
    expect(resolveWindowsCommand("C:\\x\\codex.cmd", { env, exists })).toBe("C:\\x\\codex.cmd");
    expect(resolveWindowsCommand(".\\codex", { env, exists })).toBe(".\\codex");
    expect(resolveWindowsCommand("codex.exe", { env, exists })).toBe("codex.exe");
  });

  test("unresolvable or empty-PATH names fall back unchanged (honest miss)", () => {
    expect(resolveWindowsCommand("claude", { env, exists: () => false })).toBe("claude");
    expect(resolveWindowsCommand("claude", { env: {}, exists: () => true })).toBe("claude");
  });

  /**
   * Windows env vars are case-insensitive and a spawned child can arrive with
   * `Path`, `PATH`, or both — `{...process.env, PATH: x}` on Windows leaves the
   * inherited `Path` in place beside the new `PATH`. Reading two fixed spellings
   * resolved against whichever happened to be listed first, which is how a test
   * that put shims on PATH still reached the real `git`: the branch guard then
   * read the wrong branch and the script aborted before running anything.
   */
  test("PATH and PATHEXT resolve whatever casing the child was handed", () => {
    const exists = (p: string) => p === "D:\\shims\\git.cmd";

    for (const pathKey of ["PATH", "Path", "path"]) {
      const cased = { [pathKey]: "D:\\shims", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
      expect(resolveWindowsCommand("git", { env: cased, exists })).toBe("D:\\shims\\git.cmd");
    }

    for (const extKey of ["PATHEXT", "PathExt", "pathext"]) {
      const cased = { Path: "D:\\shims", [extKey]: ".COM;.EXE;.BAT;.CMD" };
      expect(resolveWindowsCommand("git", { env: cased, exists })).toBe("D:\\shims\\git.cmd");
    }

    // Both spellings present: the shim directory must still win, whichever key
    // the platform ends up honouring.
    const both = { Path: "D:\\shims", PATH: "D:\\shims", PATHEXT: ".CMD" };
    expect(resolveWindowsCommand("git", { env: both, exists })).toBe("D:\\shims\\git.cmd");
  });
});

describe("commandInvocation", () => {
  test("POSIX platforms pass through untouched", () => {
    expect(commandInvocation("claude", ["chat", "hello world"], "darwin"))
      .toEqual({ file: "claude", args: ["chat", "hello world"], options: {} });
  });

  test("win32 .exe target spawns directly with preserved args", () => {
    const deps = { env: { PATH: "C:\\bin" }, exists: (p: string) => p === "C:\\bin\\codex.exe" };
    expect(commandInvocation("codex", ["features", "enable", "multi_agent_v2"], "win32", deps))
      .toEqual({ file: "C:\\bin\\codex.exe", args: ["features", "enable", "multi_agent_v2"], options: {} });
  });

  test("win32 generic .cmd routes through ComSpec /d /s /c with single escaping", () => {
    const deps = {
      env: { PATH: "C:\\npm", ComSpec: "C:\\WINDOWS\\system32\\cmd.exe" },
      exists: (p: string) => p === "C:\\npm\\claude.cmd",
    };
    const inv = commandInvocation("claude", ["hello world"], "win32", deps);
    expect(inv.file).toBe("C:\\WINDOWS\\system32\\cmd.exe");
    expect(inv.args).toEqual(["/d", "/s", "/c", '"C:\\npm\\claude.cmd ^"hello^ world^""']);
    expect(inv.options).toEqual({ windowsVerbatimArguments: true });
  });

  test("win32 npm local-bin shim gets cross-spawn double escaping", () => {
    const shim = "C:\\proj\\node_modules\\.bin\\foo.cmd";
    const inv = commandInvocation(shim, ["a b"], "win32", { env: {}, exists: () => true });
    expect(inv.args[3]).toBe(`"${shim} ^^^"a^^^ b^^^""`);
  });

  test("win32 ComSpec falls back to cmd.exe", () => {
    const inv = commandInvocation("x.cmd", [], "win32", { env: {}, exists: () => true });
    expect(inv.file).toBe("cmd.exe");
  });

  test("win32 ComSpec is found whatever its casing", () => {
    const inv = commandInvocation("x.cmd", [], "win32", { env: { COMSPEC: "C:\\W\\cmd.exe" }, exists: () => true });
    expect(inv.file).toBe("C:\\W\\cmd.exe");
    expect(shellInvocation("x", "win32", { COMSPEC: "C:\\W\\cmd.exe" }).file).toBe("C:\\W\\cmd.exe");
  });

  test("win32 quotes are doubled only where the shim's second parse would reach a command character", () => {
    const line = (...args: string[]) => commandInvocation("x.cmd", args, "win32", { env: {}, exists: () => true }).args[3];
    expect(line('model_provider="openai"')).toBe('"x.cmd ^"model_provider=\\^"openai\\^"^""');
    expect(line('a" & b')).toBe('"x.cmd ^"a^"^"^ ^&^ b^""');
    expect(line('a\\" | b')).toBe('"x.cmd ^"a\\\\^"^"^ ^|^ b^""');
    // Quoted again there, so the character is harmless and the form stays.
    expect(line('"a" & b')).toBe('"x.cmd ^"\\^"a\\^"^ ^&^ b^""');
    // The quoting carries over from one argument to the next.
    expect(line('12"', "a&b")).toBe('"x.cmd ^"12^"^"^" ^"a^&b^""');
    expect(line('12"', "ab")).toBe('"x.cmd ^"12\\^"^" ^"ab^""');
  });

  test("win32 a parenthesis outside of the quotes gets its own caret, and quotes stay readable for every program", () => {
    const line = commandInvocation("x.cmd", ['{"a":"b(1)"}'], "win32", { env: {}, exists: () => true }).args[3];
    expect(line).toBe('"x.cmd ^"{\\^"a\\^":\\^"b^^^(1^^^)\\^"}^""');
  });

  test("win32 an empty ComSpec falls back to cmd.exe", () => {
    for (const ComSpec of ["", "   "]) {
      expect(commandInvocation("x.cmd", [], "win32", { env: { ComSpec }, exists: () => true }).file).toBe("cmd.exe");
    }
  });
});

describe.skipIf(process.platform !== "win32")("arguments through real batch files", () => {
  const cases = [
    ["-c", 'model_provider="openai"', "app-server"], ["two words", "", "after"], ["a&b", "a|b", "a<b>c", "a^b", "(x)", "a;b,c=d"],
    ["%PATH%", "%PATH:~0,5%", "%PATH:C=D%", "50%", "%%x%%", "%~dp0", "!PATH!"], ["C:\\dir\\", "\\\\srv\\x y\\", '\\"', 'a\\"b'],
    ['say "hi"', '{"a":"b"}', '""', '"'], ['{"a":"b & c","d":"<e> | ^f (g)"}', "after"], ['x" & echo injected & "', "after"],
    ["-c", 'x="a & b" %PATH:C=D%', "after"], ["한글 é", "tab\tx"],
    // An odd quote moves what is quoted in every argument behind it.
    ['"', "a & echo injected"], ['a"', "b | echo injected"], ['a"', "b > nul"], ['a"', "b^c"], ['a"', 'b" & echo injected'],
    ['--flag="unclosed', "x&y"], ['12" monitor', "(y)", 'z"'], ['{"a":"b(1)"}', "after"], ['x" ) else echo injected "', "after"],
  ];

  test("npm's global, local and older shims and a launcher in front of them pass every argument on unchanged", () => {
    const root = mkdtempSync(join(tmpdir(), "ocx args (x) "));
    try {
      const script = join(root, "echo.ts");
      writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)))");
      const bin = join(root, "node_modules", ".bin");
      mkdirSync(bin, { recursive: true });
      const global = writeCmdShim(join(root, "codex-real.cmd"), script);
      const local = writeCmdShim(join(bin, "codex.cmd"), script);
      const wrap = (name: string, target: string): string => {
        const wrapper = join(root, name);
        writeFileSync(wrapper, buildWindowsCodexShim(target, "C:\\none\\bun.exe", "C:\\none\\cli.ts", "bundled", join(root, "token")));
        return wrapper;
      };
      // npm 6 and older put the command into a block, which a parenthesis can end.
      const older = join(root, "older.cmd");
      writeFileSync(older, `@IF EXIST "%~dp0\\none.exe" (\r\n  "%~dp0\\none.exe" "${script}" %*\r\n) ELSE (\r\n  @"${process.execPath}" "${script}" %*\r\n)\r\n`);
      const env = { ...process.env, OCX_SHIM_BYPASS: "1" };
      const wrong: unknown[] = [];
      for (const shim of [global, local, older, wrap("codex.cmd", global), wrap("codex-local.cmd", local)]) {
        for (const args of cases) {
          const { file, args: argv, options } = commandInvocation(shim, args, "win32", { env });
          const { stdout, stderr } = spawnSync(file, argv, { ...options, cwd: root, env, encoding: "utf8", windowsHide: true });
          if (stdout.trim() !== JSON.stringify(args)) wrong.push({ shim, args, stdout, stderr });
        }
      }
      expect(wrong).toEqual([]);
    } finally { removeTreeWithRetry(root); }
  }, 60_000);
});

describe("shellInvocation (sh -c analog)", () => {
  test("POSIX stays byte-identical to sh -c", () => {
    expect(shellInvocation("cat >/dev/null; printf '%s' 'x'", "darwin"))
      .toEqual({ file: "sh", args: ["-c", "cat >/dev/null; printf '%s' 'x'"], options: {} });
  });

  test("win32 wraps the verbatim command in the outer quotes /s requires", () => {
    const cmd = '"C:\\Program Files\\executor.exe" --json';
    expect(shellInvocation(cmd, "win32", { ComSpec: "C:\\WINDOWS\\system32\\cmd.exe" })).toEqual({
      file: "C:\\WINDOWS\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", `"${cmd}"`],
      options: { windowsVerbatimArguments: true },
    });
  });

  test("win32 metacharacters in the configured command stay verbatim (CMD-native syntax contract)", () => {
    const cmd = "type in.json | executor.exe --mode=full & echo done";
    const inv = shellInvocation(cmd, "win32", {});
    expect(inv.file).toBe("cmd.exe");
    expect(inv.args[3]).toBe(`"${cmd}"`);
  });
});
