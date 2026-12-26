import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { olderClaudeCodeTiers, resolveAutoContext } from "../../src/claude/context-windows";
import { olderClaudeCodeTierLines } from "../../src/claude/shell-tier-fallback";
import { CLAUDE_CODE_TIER_FILLS } from "../../src/claude/tier-fills";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const OPUS = "ANTHROPIC_DEFAULT_OPUS_MODEL";
const SONNET = "ANTHROPIC_DEFAULT_SONNET_MODEL";
const { current, older, minClaudeCode } = CLAUDE_CODE_TIER_FILLS;
const CURRENT = [current.opus + "[1m]", current.sonnet + "[1m]"];
const OLDER = [older.opus + "[1m]", older.sonnet + "[1m]"];
const WINDOWS = Object.fromEntries([...Object.values(current), ...Object.values(older)].map(id => [id, 1_000_000]));
const AUTO = resolveAutoContext({});

const floor = minClaudeCode.split(".").map(Number) as [number, number, number];
const BELOW = [floor[0], floor[1], floor[2] - 1].join(".");

// The generated file is macOS only; its installed hook is for zsh, and people source it from bash.
const SHELLS = ["bash", "zsh", "dash"].flatMap(name => {
  const path = Bun.which(name);
  return path ? [[name, path] as const] : [];
});

let root = "";
let bin = "";
let started = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx claude tiers "));
  bin = join(root, "home dir", ".local", "bin");
  started = join(root, "claude-was-started");
  mkdirSync(bin, { recursive: true });
});
afterEach(() => removeTreeWithRetry(root));

function executable(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n: > '" + started + "'\n", { mode: 0o755 });
  return path;
}

function launcher(target: string): void {
  symlinkSync(target, join(bin, "claude"));
}

function packageJson(dir: string, name: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, bin: { claude: "bin/claude.exe" } }, null, 2) + "\n");
}

const LAYOUTS: Record<string, (version: string) => void> = {
  // The launcher links to a versioned name that is itself a link into the app bundle.
  "native installer": version => {
    const versions = join(root, "home dir", ".local", "share", "claude", "versions");
    const app = join("bundles", version + "@0a1b2c3d", "claude.app", "Contents", "MacOS", "claude");
    executable(join(versions, app));
    symlinkSync(app, join(versions, version));
    launcher(join(versions, version));
  },
  "native installer, linked straight to the bundle": version => {
    launcher(executable(join(root, "home dir", ".local", "share", "claude", "versions", "bundles", version + "@0a1b2c3d", "claude.app", "Contents", "MacOS", "claude")));
  },
  "Bun global": version => {
    const scope = join(root, "home dir", ".local", "install", "global", "node_modules", "@anthropic-ai");
    packageJson(join(scope, "claude-code"), "@anthropic-ai/claude-code", version);
    executable(join(scope, "claude-code-darwin-arm64", "claude"));
    launcher("../install/global/node_modules/@anthropic-ai/claude-code-darwin-arm64/claude");
  },
  "npm global": version => {
    const dir = join(root, "home dir", ".local", "lib", "node_modules", "@anthropic-ai", "claude-code");
    packageJson(dir, "@anthropic-ai/claude-code", version);
    executable(join(dir, "bin", "claude.exe"));
    launcher("../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe");
  },
  "Homebrew cask": version => launcher(executable(join(root, "Caskroom", "claude-code", version, "claude"))),
  "Homebrew latest cask": version => launcher(executable(join(root, "Caskroom", "claude-code@latest", version, "claude"))),
  "link to another launcher": version => {
    const real = join(root, "real bin", "claude");
    mkdirSync(dirname(real), { recursive: true });
    symlinkSync(executable(join(root, "Caskroom", "claude-code", version, "claude")), real);
    launcher(real);
  },
};

function run(shell: string, options: { env?: Record<string, string>; before?: string; config?: Parameters<typeof olderClaudeCodeTiers>[0] } = {}) {
  const file = join(root, "claude-env.sh");
  const lines = olderClaudeCodeTierLines(olderClaudeCodeTiers(options.config, WINDOWS, AUTO), value => "'" + value + "'");
  writeFileSync(file, lines.join("\n") + "\n");
  const script = [options.before ?? "", '. "$OCX_FILE"', "printf '%s\\n' \"$" + "{" + OPUS + "-unset}\" \"$" + "{" + SONNET + "-unset}\""].join("\n");
  const result = Bun.spawnSync([shell, ...(shell.endsWith("zsh") ? ["-f"] : []), "-c", script], {
    env: { PATH: bin + ":/usr/bin:/bin", HOME: join(root, "home dir"), OCX_FILE: file, [OPUS]: CURRENT[0]!, [SONNET]: CURRENT[1]!, ...options.env },
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(existsSync(started)).toBe(false);
  return result.stdout.toString().split("\n").slice(0, -1);
}

describe.skipIf(process.platform === "win32").each(SHELLS)("automatic tier models in a %s shell", (_name, shell) => {
  describe.each(Object.keys(LAYOUTS))("%s", layout => {
    test.each([
      [BELOW, OLDER],
      ["2.0.999", OLDER],
      ["1.9.9", OLDER],
      [minClaudeCode, CURRENT],
      ["2.2.0", CURRENT],
      ["3.0.0", CURRENT],
      [BELOW + "-beta.1", CURRENT],
      ["latest", CURRENT],
    ])("Claude Code %s", (version, expected) => {
      LAYOUTS[layout]!(version);
      expect(run(shell)).toEqual(expected);
    });
  });

  test("keeps the shared values when the version cannot be proven", () => {
    expect(run(shell)).toEqual(CURRENT); // no claude at all
    executable(join(bin, "claude"));
    expect(run(shell)).toEqual(CURRENT); // a script or shim that is not a link
  });

  test("identifies the native installer on a launcher-only PATH", () => {
    LAYOUTS["native installer"]!(BELOW);
    expect(run(shell, { env: { PATH: bin } })).toEqual(OLDER);
  });

  test("keeps the shared values for an alias, a function and an unrelated or dangling link", () => {
    LAYOUTS["Homebrew cask"]!(BELOW);
    const expandAliases = shell.endsWith("bash") ? "shopt -s expand_aliases\n" : "";
    expect(run(shell, { before: expandAliases + "alias claude='/opt/other/claude --flag'" })).toEqual(CURRENT);
    expect(run(shell, { before: "claude() { :; }" })).toEqual(CURRENT);
    removeTreeWithRetry(join(bin, "claude"));
    launcher(executable(join(root, "v2.1.100", "tools", "claude")));
    expect(run(shell)).toEqual(CURRENT);
    removeTreeWithRetry(join(root, "v2.1.100"));
    expect(run(shell)).toEqual(CURRENT);
  });

  test("keeps the shared values when package.json is missing or has no version", () => {
    LAYOUTS["npm global"]!(BELOW);
    const manifest = join(root, "home dir", ".local", "lib", "node_modules", "@anthropic-ai", "claude-code", "package.json");
    writeFileSync(manifest, "{}\n");
    expect(run(shell)).toEqual(CURRENT);
    removeTreeWithRetry(manifest);
    expect(run(shell)).toEqual(CURRENT);
  });

  test("reads a one-line package.json without a final newline", () => {
    LAYOUTS["npm global"]!(BELOW);
    const manifest = join(root, "home dir", ".local", "lib", "node_modules", "@anthropic-ai", "claude-code", "package.json");
    writeFileSync(manifest, JSON.stringify({ name: "@anthropic-ai/claude-code", version: BELOW, bin: { claude: "x" } }));
    expect(run(shell)).toEqual(OLDER);
  });

  test("stops reading a package.json that has no version near the top", () => {
    LAYOUTS["npm global"]!(BELOW);
    const manifest = join(root, "home dir", ".local", "lib", "node_modules", "@anthropic-ai", "claude-code", "package.json");
    writeFileSync(manifest, "{\n" + "\n".repeat(60) + '"version": "' + BELOW + '"}\n');
    expect(run(shell)).toEqual(CURRENT);
  });

  test("is not affected by aliases for the commands it uses", () => {
    LAYOUTS["native installer"]!(BELOW);
    const flag = shell.endsWith("zsh") ? "-g " : "";
    const before = (shell.endsWith("bash") ? "shopt -s expand_aliases\n" : "")
      + ["readlink", "command"].map(name => "alias " + flag + name + "='echo aliased;'").join("\n");
    expect(run(shell, { before })).toEqual(OLDER);
  });

  test("changes only a slot that holds exactly the automatic value", () => {
    LAYOUTS["Homebrew cask"]!(BELOW);
    expect(run(shell, { env: { [OPUS]: "my/own-model" } })).toEqual(["my/own-model", OLDER[1]!]);
    expect(run(shell, { env: { [OPUS]: current.opus } })).toEqual([current.opus, OLDER[1]!]);
    expect(run(shell, { env: { [SONNET]: "" } })).toEqual([OLDER[0]!, ""]);
  });

  test("leaves a tier chosen in OpenCodex alone, even when it equals the automatic value", () => {
    LAYOUTS["Homebrew cask"]!(BELOW);
    expect(run(shell, { config: { tierModels: { opus: current.opus } } })).toEqual([CURRENT[0]!, OLDER[1]!]);
    expect(run(shell, { config: { tierModels: { opus: current.opus, sonnet: CURRENT[1]! } } })).toEqual(CURRENT);
  });

  test("works under strict shell options and leaves no function or variable behind", () => {
    LAYOUTS["native installer"]!(BELOW);
    const strict = shell.endsWith("zsh")
      ? "setopt err_exit no_unset warn_create_global extended_glob ksh_arrays no_clobber"
      : "set -euC";
    expect(run(shell, { before: strict })).toEqual(OLDER);
    const file = join(root, "claude-env.sh");
    const after = Bun.spawnSync([shell, "-c", '. "$OCX_FILE"; { set; typeset -f 2>/dev/null; } | grep "^_*ocx_"; :'], {
      env: { PATH: bin + ":/usr/bin:/bin", OCX_FILE: file, [OPUS]: CURRENT[0]!, [SONNET]: CURRENT[1]! },
    });
    expect(after.stdout.toString()).toBe("");
  });
});

describe("tiers the shell file may lower", () => {
  test("lists both unset tiers with the values each version gets", () => {
    expect(olderClaudeCodeTiers(undefined, WINDOWS, AUTO)).toEqual([
      { name: OPUS, current: CURRENT[0]!, older: OLDER[0]! },
      { name: SONNET, current: CURRENT[1]!, older: OLDER[1]! },
    ]);
  });

  test("lists nothing under 200k accounting, without a context map, or when both tiers are chosen", () => {
    const config = { contextAccounting: "200k" };
    expect(olderClaudeCodeTiers(config, WINDOWS, resolveAutoContext(config))).toEqual([]);
    expect(olderClaudeCodeTiers(undefined, {}, AUTO)).toEqual([]);
    expect(olderClaudeCodeTiers({ tierModels: { opus: "a/b", sonnet: "c/d" } }, WINDOWS, AUTO)).toEqual([]);
    expect(olderClaudeCodeTierLines([], value => value)).toEqual([]);
  });
});
