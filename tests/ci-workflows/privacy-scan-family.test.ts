/**
 * The privacy scan and native/goat2: made-up keys in the unchanged upstream files are allowed by the SHA-256
 * of the value and the path together, and patches are scanned like the Rust sources they change.
 *
 * Values and paths are assembled at runtime so this file holds none of its own.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PRIVACY_ALLOW_FILE, parsePrivacyAllow, privacyAllowText, scanText, shouldScan } from "../../scripts/privacy-scan";
import { fixtureGitEnv } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const FIXTURES = "native/goat2/packages/secret-redaction/fixtures.json";
const PATCH = "native/goat2/patches/0001-x.patch";
const key = (letter: string): string => ["sk", "live", letter.repeat(24)].join("-");
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const home = (name: string): string => ["", "Users", name, "x"].join("/");
const kinds = (file: string, text: string, allow?: Parameters<typeof scanText>[2]): string[] => scanText(file, text, allow).map(finding => finding.kind);

describe("the allowance for upstream test data", () => {
  const allow = new Map([[FIXTURES, new Set([hash(key("a"))])]]);

  test("needs the path and the value", () => {
    expect(kinds(FIXTURES, key("a"), allow)).toEqual([]);
    expect(kinds(FIXTURES, key("b"), allow)).toEqual(["token-looking"]);
    expect(kinds(FIXTURES, key("a") + " " + key("b"), allow)).toEqual(["token-looking"]);
    for (const file of ["native/goat2/packages/secret-redaction/rules.json", "native/ocx-acp/src/lib.rs", "src/index.ts"]) {
      expect(kinds(file, key("a"), allow), file).toEqual(["token-looking"]);
    }
    expect(kinds(FIXTURES, key("a"))).toEqual(["token-looking"]);
  });

  test("the file holds hashes for paths in native/goat2 and nothing else", () => {
    expect(parsePrivacyAllow(privacyAllowText(allow))).toEqual(allow);
    for (const files of [{ [FIXTURES]: [key("a")] }, { [FIXTURES]: [] }, { "src/index.ts": [hash("x")] }, { "native/goat2/../../src/index.ts": [hash("x")] }]) {
      expect(() => parsePrivacyAllow(JSON.stringify({ format: 1, files })), JSON.stringify(files)).toThrow(PRIVACY_ALLOW_FILE);
    }
  });

  test("every value allowed in this repository is still there", () => {
    for (const [file, hashes] of parsePrivacyAllow(readFileSync(repoPath(...PRIVACY_ALLOW_FILE.split("/")), "utf8"))) {
      const found = new Set(scanText(file, readFileSync(repoPath(...file.split("/")), "utf8")).map(finding => hash(finding.value)));
      expect([...hashes].filter(value => !found.has(value)), file).toEqual([]);
    }
  });
});

describe("patches", () => {
  /** One hunk that removes and adds a line, with the headers git writes. */
  const hunk = (path: string, removed: string, added: string, to = "b/" + path): string =>
    ["diff --git a/" + path + " b/" + path, "--- a/" + path, "+++ " + to, "@@ -1 +1 @@", "-" + removed, "+" + added, ""].join("\n");
  const RUST = "crates/goat2-x/src/lib.rs";

  test("the allowance for Rust covers the hunks of Rust files only", () => {
    const url = "https://" + ["user:pw", "accounts.real-host.org"].join("@");
    for (const text of [home("alice"), url]) {
      const kind = text === url ? "email" : "home-path";
      expect(kinds(PATCH, hunk(RUST, text, text)), kind).toEqual([]);
      expect(kinds(PATCH, hunk("Cargo.toml", text, "x")), kind).toEqual([kind]);
      expect(kinds(PATCH, hunk(RUST, text, "x") + hunk("Cargo.toml", "x", text) + hunk(RUST, "x", text)), kind).toEqual([kind]);
      // A removed line that starts with two dashes looks like the header of a file.
      expect(kinds(PATCH, hunk("notes.md", "-- a/" + RUST, "++ b/" + RUST) + "@@ -9 +9 @@\n-" + text + "\n+x\n"), kind).toEqual([kind]);
      expect(kinds(PATCH, text + "\n" + hunk(RUST, "x", "y")), kind).toEqual([kind]);
      expect(kinds(PATCH, hunk(RUST, "x", "y") + text + "\n"), kind).toEqual([kind]);
    }
    expect(kinds(PATCH, hunk(RUST, home("alice"), "", "/dev/null"))).toEqual([]);
    // Text that only looks like a patch of a Rust file.
    const text = home("alice"), good = hunk(RUST, text, "x");
    for (const forged of [
      good.replace("@@ -1 +1 @@", "@@ -1,100 +1,100 @@"), good.replace("@@ -1 +1 @@", "@@ -1,2 +1 @@"), good.replace(/^diff .*\n/, ""), good.replace("--- a/", "--- "),
      good.replace("+++ b/" + RUST, "+++ b/other.rs"), good.replace("+++ b/" + RUST + "\n", ""), good.replace("@@ -1 +1 @@\n", ""), good.replace(/ b\/crates\S+/, " b/notes.md"),
    ]) expect(kinds(PATCH, forged), forged).toEqual(["home-path"]);
  });

  test("a home directory is a finding in a Rust source and in a patch", () => {
    expect(shouldScan(PATCH)).toBe(true);
    for (const file of ["native/goat2/crates/goat2-x/src/lib.rs", PATCH]) {
      expect(kinds(file, '+    let path = "' + home("somebody") + '";'), file).toEqual(["home-path"]);
    }
    expect(kinds("native/goat2/crates/goat2-x/src/lib.rs", '     let path = "' + home("alice") + '";')).toEqual([]);
    // The sign in front of a line does not hide a path that starts the line.
    for (const sign of ["+", "-", " "]) expect(kinds(PATCH, sign + ["", "home", "somebody", "x"].join("/")), sign).toEqual(["home-path"]);
    expect(kinds(PATCH, "+" + key("a"))).toEqual(["token-looking"]);
  });
});

describe("the scan of a checkout", () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "ocx-privacy-family-")); });
  afterEach(() => removeTreeWithRetry(directory));
  const run = (command: string[]) => Bun.spawnSync(command, { cwd: directory, env: fixtureGitEnv(), stdout: "pipe", stderr: "pipe" });
  function scan(files: Record<string, string>): { ok: boolean; stderr: string } {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), text);
    }
    expect(run(["git", "init", "--quiet"]).success).toBe(true);
    expect(run(["git", "add", "-A"]).success).toBe(true);
    const result = run([process.execPath, repoPath("scripts", "privacy-scan.ts")]);
    return { ok: result.success, stderr: result.stderr.toString() };
  }

  test("passes with the known values, and one new made-up value fails it", () => {
    const allow = privacyAllowText(new Map([[FIXTURES, new Set([hash(key("a"))])]]));
    expect(scan({ [PRIVACY_ALLOW_FILE]: allow, [FIXTURES]: JSON.stringify([key("a")]) })).toEqual({ ok: true, stderr: "" });
    const failed = scan({ [FIXTURES]: JSON.stringify([key("a"), key("b")]) });
    expect(failed.ok).toBe(false);
    expect(failed.stderr).toContain(FIXTURES + ":1 token-looking: <redacted>");
    expect(failed.stderr).not.toContain(key("b"));
  });

  test("a home directory in a Rust source or a patch fails it", () => {
    for (const file of ["native/goat2/crates/goat2-x/src/lib.rs", PATCH]) {
      expect(scan({ [file]: "+// " + home("somebody") + "\n" }), file).toMatchObject({ ok: false });
      writeFileSync(join(directory, file), "\n");
    }
  });
});
