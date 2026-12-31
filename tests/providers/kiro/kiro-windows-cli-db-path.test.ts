import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { resolveKiroCliNativeSessionEntries } from "../../../src/oauth/kiro-credentials";

describe("kiro-cli native session store resolution", () => {
  const WIN_HOME = "C:\\Users\\u";

  test("win32 uses %LOCALAPPDATA%\\Kiro-Cli\\data.sqlite3 (the path verified on issue #710)", () => {
    const entries = resolveKiroCliNativeSessionEntries({
      env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      platform: "win32",
      home: WIN_HOME,
    });

    expect(entries).toEqual([
      { location: "kiro-cli-windows-data", path: "C:\\Users\\u\\AppData\\Local\\Kiro-Cli\\data.sqlite3" },
    ]);
  });

  // Middle rung of the win32 chain (LOCALAPPDATA -> USERPROFILE -> injected home). A blank
  // LOCALAPPDATA must fall THROUGH rather than produce a rootless `\AppData\Local\...` path.
  test("win32 falls back to %USERPROFILE%\\AppData\\Local when LOCALAPPDATA is blank", () => {
    const entries = resolveKiroCliNativeSessionEntries({
      env: { LOCALAPPDATA: "   ", USERPROFILE: "C:\\Users\\u" },
      platform: "win32",
      home: "D:\\injected-home",
    });

    expect(entries).toEqual([
      { location: "kiro-cli-windows-data", path: "C:\\Users\\u\\AppData\\Local\\Kiro-Cli\\data.sqlite3" },
    ]);
  });

  test("win32 falls back to the injected home when no Windows env var is usable", () => {
    for (const env of [{}, { LOCALAPPDATA: "" }, { LOCALAPPDATA: "", USERPROFILE: "" }]) {
      const entries = resolveKiroCliNativeSessionEntries({ env, platform: "win32", home: WIN_HOME });

      expect(entries).toEqual([
        { location: "kiro-cli-windows-data", path: "C:\\Users\\u\\AppData\\Local\\Kiro-Cli\\data.sqlite3" },
      ]);
    }
  });

  test("darwin keeps the Application Support store", () => {
    const entries = resolveKiroCliNativeSessionEntries({
      env: {},
      platform: "darwin",
      home: "/Users/x",
    });

    expect(entries).toEqual([
      { location: "kiro-cli-data", path: "/Users/x/Library/Application Support/kiro-cli/data.sqlite3" },
    ]);
  });

  test("linux keeps the XDG-style share store", () => {
    const entries = resolveKiroCliNativeSessionEntries({
      env: {},
      platform: "linux",
      home: "/home/u",
    });

    expect(entries).toEqual([
      { location: "kiro-cli-linux-data", path: "/home/u/.local/share/kiro-cli/data.sqlite3" },
    ]);
  });

  // The list also feeds forced-login snapshot/rollback, which must never touch a foreign platform's
  // database: exactly one entry per platform, and Windows env vars never leak into POSIX resolution.
  test("resolution is one native store per platform and ignores foreign env vars", () => {
    const windowsEnv = { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", USERPROFILE: "C:\\Users\\u" };

    for (const platform of ["win32", "darwin", "linux"] as const) {
      expect(resolveKiroCliNativeSessionEntries({ env: windowsEnv, platform, home: "/home/u" })).toHaveLength(1);
    }

    expect(resolveKiroCliNativeSessionEntries({ env: windowsEnv, platform: "linux", home: "/home/u" })).toEqual([
      { location: "kiro-cli-linux-data", path: "/home/u/.local/share/kiro-cli/data.sqlite3" },
    ]);
  });

  test("darwin and linux branches pin posix.join so a Windows host cannot flip the separator", () => {
    const source = readFileSync(
      new URL("../../../src/oauth/kiro-credentials.ts", import.meta.url),
      "utf-8",
    );
    const resolver = source.slice(source.indexOf("export function resolveKiroCliNativeSessionEntries"));
    const body = resolver.slice(0, resolver.indexOf("\n}"));

    const darwinLine = body.split("\n").find(line => line.includes("kiro-cli-data"))!;
    const linuxLine = body.split("\n").find(line => line.includes("kiro-cli-linux-data"))!;

    expect(darwinLine).toContain("posix.join(");
    expect(linuxLine).toContain("posix.join(");
    expect(/[^.]\bjoin\(/.test(darwinLine.replace("posix.join(", "posix_join("))).toBe(false);
    expect(/[^.]\bjoin\(/.test(linuxLine.replace("posix.join(", "posix_join("))).toBe(false);
  });
});
