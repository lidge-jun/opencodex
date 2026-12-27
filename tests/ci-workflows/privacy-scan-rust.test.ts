/**
 * The privacy scan reads Rust sources. They carry the same home paths, addresses and keys as the other
 * sources, and their unit tests sit beside the code, so made-up names are allowed in every .rs file.
 *
 * Paths and keys are assembled at runtime so this file holds none of its own.
 */
import { describe, expect, test } from "bun:test";
import { scanText, shouldScan } from "../../scripts/privacy-scan";

const FILE = "native/ocx-acp/src/launch.rs";
const kinds = (file: string, text: string): string[] => scanText(file, text).map(finding => finding.kind);
const mac = (name: string, rest = "/x") => ["", "Users", name].join("/") + rest;
const linux = (name: string, rest = "/x") => ["", "home", name].join("/") + rest;
const windows = (name: string, separator: string) => ["C:", "Users", name, "x"].join(separator);

describe("privacy scan: Rust sources", () => {
  test("Rust files are scanned", () => {
    for (const file of [FILE, "native/goat2/core/src/lib.rs", "desktop/src-tauri/src/startup.rs"]) expect(shouldScan(file)).toBe(true);
    expect(shouldScan("native/ocx-acp/Cargo.lock")).toBe(false);
  });

  test("a person's home directory is a finding on each platform", () => {
    for (const path of [
      mac("somebody"), mac("some.body"), mac("somebody", ""), linux("somebody"), linux("somebody", ""),
      windows("somebody", "\\"), windows("somebody", "\\\\"), windows("somebody", "/"),
    ]) {
      for (const text of ['let p = "' + path + '";', "// see " + path + ".", "file://" + path]) expect(kinds(FILE, text), text).toEqual(["home-path"]);
    }
  });

  test("a home directory after an escape or a compiler option, and other spellings, are findings", () => {
    for (const text of [
      ...["\\n", "\\t", "\\r"].flatMap(escape => [escape + linux("somebody"), escape + windows("somebody", "\\\\")]),
      "-I" + linux("somebody"), "-L" + linux("somebody"), "/var" + linux("somebody"),
      windows("somebody", "\\".repeat(4)), windows("somebody", "\\\\").replace("Users", "users"), linux("jos\u00e9"), mac("\uc900"),
    ]) expect(kinds(FILE, text), text).toEqual(["home-path"]);
  });

  test("the agreed made-up names are allowed", () => {
    for (const name of ["fixture", "test", "alice", "example", "dev"]) {
      for (const path of [mac(name), linux(name), windows(name, "\\\\")]) expect(kinds(FILE, path), path).toEqual([]);
    }
    // A name that only starts like one is still somebody's.
    for (const name of ["alice.smith", "dev-somebody", "tests"]) expect(kinds(FILE, mac(name)), name).toEqual(["home-path"]);
  });

  test("a folder called home and a placeholder are not home directories", () => {
    for (const path of ["/fixture/home/Library/x", "/home/{user}/x", "/home/", "/api/users/list"]) expect(kinds(FILE, path), path).toEqual([]);
  });

  test("the allowance for made-up names covers Rust only", () => {
    expect(kinds("src/example.ts", mac("alice"))).toEqual(["home-path"]);
  });

  test("made-up URL credentials are allowed, and a person's address in a URL is not", () => {
    const host = "accounts.real-host.org";
    for (const user of ["a", "user:pw", "u:p"]) expect(kinds(FILE, '"https://' + [user, host].join("@") + '/x"'), user).toEqual([]);
    for (const text of [["pw", host], ["https://some.body", host], ["https://somebody:pw", host], ["https://user:some.body", host], ["mailto:a", host]]) {
      expect(kinds(FILE, text.join("@")), text[0]).toEqual(["email"]);
    }
    expect(kinds("src/example.ts", "https://" + ["user:pw", host].join("@"))).toEqual(["email"]);
  });

  test("keys and addresses are findings, and reserved example hosts are not", () => {
    expect(kinds(FILE, ["sk", "live", "a".repeat(24)].join("-"))).toEqual(["token-looking"]);
    expect(kinds(FILE, "Bearer " + "b".repeat(32))).toEqual(["bearer-token"]);
    for (const host of ["mail.org", "notexample.com", "example.com.mail.org"]) expect(kinds(FILE, ["u", host].join("@")), host).toEqual(["email"]);
    for (const host of ["a.example", "api.example.com", "example.org"]) expect(kinds(FILE, "https://" + ["u:p", host].join("@")), host).toEqual([]);
  });
});
